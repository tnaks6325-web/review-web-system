/* ══════════════════════════════════════════════════════════════
   모집공고 발행·수정 모달 (공유 마크업 · v2 레일 배치)

   원래 admin.html 에 인라인으로 있던 #recruitModal(rf_* 필드)을 **모듈로 뺐다**.
   리뷰웹시스템[3버전]에서도 같은 모달로 발행·수정하려면 마크업이 한 벌이어야 한다 —
   사본을 만들면 필드가 하나만 늘어도 두 화면이 어긋나고, 저장 로직(index-recruit.js)이
   한쪽에서만 동작한다(레포가 반복해서 경고하는 그 드리프트).

   ── v2 재구성(디자인 시안 C — docs/design-recruit-modal-v2.html) ──
   · **참여형이 기본**: 참여형 스위치(녹색 박스)를 화면에서 없앴다. 체크박스 자체는
     hidden 으로 살아 있어(저장 페이로드·서버 분기 무변경) 신규 공고는 항상 켜져 열리고,
     레거시(일반) 공고를 열면 index-recruit 프리필이 꺼서 전용 카드가 숨고 안내가 뜬다.
   · **통일 카드 문법**: 색 박스 4종(녹·녹·보라·주황)을 전부 버리고 흰 카드(.rf-card)
     + 회색 헤더바 한 벌로 통일. 라벨은 82px 우측정렬 한 종(.rf-hrow).
   · **레일 = 배치 편집기**: 좌측 목차 레일에서 ⠿ 를 끌면 본문 카드가 같은 순서로
     재배열되고 localStorage(rf_layout_v1)에 관리자별 저장된다(서버 변경 0).
     고정 2(연결=맨 위 · 게시·점검=맨 아래) + 자유 5(진행상품/모집조건/리뷰비/상품정보/작업내용).
     레일은 진행 상태판 겸용(● 필수 미입력 · ⚠ 경고 · ✓ 입력됨) + 클릭 = 해당 카드로 스크롤.

   ★ 필드 ID는 한 글자도 바꾸지 않았다 — index-recruit.js 의 프리필·저장 로직과
     회귀가드(recruitModalLayout.test.js)가 ID로 묶여 있다.
   ★ 마운트는 멱등 — 이미 있으면 아무 것도 하지 않는다(두 번 부르는 화면 대비).

   사용: <div id="recruitModalMount"></div> 를 두고 이 스크립트를 로드하면 자동 마운트.
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  var HTML = `<div id="recruitModal" class="modal-overlay hidden" style="display:none">
  <div class="modal-box rf-box" style="max-width:1124px;width:97%;max-height:94vh;display:flex;flex-direction:column;overflow:hidden">
    <div class="modal-header">
      <h3 id="recruitModalTitle"><i class="fas fa-bullhorn"></i> 모집공고 설정</h3>
      <button class="btn-icon-sm" onclick="closeRecruitModal()"><i class="fas fa-times"></i></button>
    </div>
    <!-- 중앙 편집 / 우측 미리보기. 좌측 단계 레일은 긴 설정 흐름을 끊어 제거했다. -->
    <div class="rf-split">
      <!-- 이전 카드 편집기는 렌더링하지 않는다. 필드 순서 이동식 UI를 방지한다. -->
      <template id="rf_legacy_card_editor_markup"><div class="rf-main">
    <div id="editorScroller" class="modal-body" style="padding:14px 16px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;flex:1;min-height:0" tabindex="0" aria-label="모집공고 수정 항목">

      <!-- 게시 정보는 시안과 같이 중앙 편집부 최상단에 직접 둔다. 저장 필드 ID는 유지한다. -->
      <section class="rf-card rf-publish-card" data-sec="pub">
        <div class="rf-cb">
          <div class="rf-hrow rf-title-row"><span class="rf-hl">공고 제목 <span class="rform-req">*</span></span>
            <div class="rf-title-control"><input id="rf_title" type="text" class="rform-input" placeholder="예) 쿠팡 립밤 리뷰 모집" maxlength="100"><div id="rf_status_buttons" class="rf-status-buttons"><button type="button" data-rf-status="draft" onclick="RecruitModal.setStatus('draft')">일시대기</button><button type="button" data-rf-status="active" onclick="RecruitModal.setStatus('active')">모집중</button><button type="button" data-rf-status="closed" onclick="RecruitModal.setStatus('closed')">마감</button></div></div></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">유의사항</span><div><textarea id="rf_notes" class="rform-input" rows="2" placeholder="참여 전 모두에게 공개되는 짧은 안내만 — 예) 와우회원 전용 · 계정당 1회" style="resize:vertical"></textarea><div class="rf-help">공고 카드에 노출되는 안내문</div><div id="rf_clean_notes"></div></div></div>
          <div class="rf-hrow"><span class="rf-hl">모집인원 <small>(레거시)</small></span><input id="rf_max_slots" type="number" class="rform-input" placeholder="0=무제한" min="0" value="0"></div>
          <select id="rf_status" class="rform-input" onchange="RecruitModal.syncStatusButtons()" hidden><option value="draft">임시저장</option><option value="active">모집중</option><option value="closed">마감</option></select>
          <input type="checkbox" id="rf_participation" checked onchange="onParticipationToggle(this.checked)" style="display:none"><input type="hidden" id="rf_work_kind">
        </div>
      </section>

      <!-- ═══ 🔗 연결 · 기본 (고정 맨 위 — 연결하면 옵션표 프리필·현영 판정·시트 일정을 자동으로 쓴다) ═══ -->
      <div class="rf-card" data-sec="link">
        <div class="rf-ch"><span class="rf-pinbadge">고정</span><span class="rf-ct">🔗 연결 · 기본</span><span id="rf_link_heading_note" class="rf-cn">시트·탭 연결은 나중에 추가할 수 있습니다</span></div>
        <div class="rf-cb">
      <div id="rf_sheet_link_row" class="rf-grid2">
        <div class="rf-hrow"><span class="rf-hl">시트명 <span class="rf-optional">선택</span></span>
          <select id="rf_linked_campaign" class="rform-input" onchange="onLinkedCampaignChange(this)">
            <option value="">① 캠페인(시트) 선택</option>
          </select><div id="rf_linked_campaign_reference" class="rf-linked-reference" aria-live="polite">작업오더에서 연결되면 자동 표시됩니다.</div></div>
        <div class="rf-hrow"><span class="rf-hl">탭명 <span class="rf-optional">선택</span></span>
          <select id="rf_linked_tab" class="rform-input" onchange="onLinkedTabChange(this)" disabled>
            <option value="">② 탭 선택 (시트 먼저)</option>
          </select><div id="rf_linked_tab_reference" class="rf-linked-reference" aria-live="polite">작업오더에서 연결되면 자동 표시됩니다.</div></div>
      </div>
      <div id="rf_linked_tab_info" hidden style="display:none;font-size:.72rem;color:var(--ok,#1a7f37);font-weight:600;margin:-4px 0 4px 90px">
        <i class="fas fa-link"></i> <span id="rf_linked_tab_text"></span>
      </div>
      <div id="rf_work_order_link_info" hidden style="display:none;font-size:.72rem;color:var(--ok,#1a7f37);font-weight:600;margin:-4px 0 4px 90px"></div>
      <!-- 탭이 비어 있을 때: 왜 비었는지(작업오더의 탭을 못 찾음) + 제목 유사도 추천.
           ★ 조용한 빈칸 금지 — 자동점검은 "gid 가 필요해요"라고만 하고 사유를 말하지 않는다. -->
      <div id="rf_linked_tab_note" style="display:none"></div>
      <div class="rf-grid2">
        <div class="rf-hrow"><span class="rf-hl">담당자 <span class="rform-req">*</span></span>
          <div>
            <div style="display:flex;gap:6px;flex-wrap:wrap" id="rf_manager_btns">
              <button class="rchan-btn" data-group="manager" data-val="만두" onclick="selectRfBtn('manager',this)">🥟 만두</button>
              <button class="rchan-btn" data-group="manager" data-val="망고" onclick="selectRfBtn('manager',this)">🥭 망고</button>
            </div>
            <input id="rf_manager" type="hidden">
          </div></div>
        <div class="rf-hrow"><span class="rf-hl">구매채널 <span class="rform-req">*</span></span>
          <div>
            <div style="display:flex;gap:6px;flex-wrap:wrap" id="rf_channel_btns">
              <button class="rchan-btn" data-group="channel" data-val="쿠팡" onclick="selectRfBtn('channel',this)">🛒 쿠팡</button>
              <button class="rchan-btn" data-group="channel" data-val="네이버" onclick="selectRfBtn('channel',this)">🟢 네이버</button>
              <button class="rchan-btn" data-group="channel" data-val="올리브영" onclick="selectRfBtn('channel',this)">🫒 올리브영</button>
              <button class="rchan-btn" data-group="channel" data-val="카카오메이커스" onclick="selectRfBtn('channel',this)">💛 카카오메이커스</button>
              <button class="rchan-btn" data-group="channel" data-val="직접입력" onclick="selectRfBtn('channel',this)">✏ 직접</button>
            </div>
            <input id="rf_channel_custom" type="text" class="rform-input" placeholder="채널명 직접 입력" style="margin-top:6px;display:none" maxlength="30">
            <input id="rf_channel" type="hidden">
          </div></div>
      </div>
      <div class="rf-grid2">
        <div class="rf-hrow"><span class="rf-hl">배송유형</span>
          <select id="rf_delivery_type" class="rform-input">
            <option value="">선택 안 함</option>
            <option value="실배송">실배송</option>
            <option value="빈박스">빈박스</option>
            <option value="택배발송대행">택배발송대행</option>
            <option value="직접배송(가구 등)">직접배송(가구 등)</option>
            <option value="회수">회수</option>
            <option value="혼합">혼합</option>
          </select>
          <div id="rf_delivery_toggle" class="rf-delivery-toggle" role="group" aria-label="배송유형">
            <button type="button" data-rf-delivery="실배송">실배송</button>
            <button type="button" data-rf-delivery="빈박스">빈박스</button>
            <button type="button" data-rf-delivery="택배발송대행">택배발송대행</button>
            <button type="button" data-rf-delivery="직접배송(가구 등)">직접배송(가구 등)</button>
            <button type="button" data-rf-delivery="회수">회수</button>
            <button type="button" data-rf-delivery="혼합">혼합</button>
          </div></div>
        <div class="rf-hrow rf-parity-time-row"><span class="rf-hl">구매시간대</span>
          <div class="rf-parity-time-control">
            <input id="rf_time_range" type="hidden" value=""><input id="rf_window_start" type="hidden" value=""><input id="rf_window_end" type="hidden" value="">
            <div class="rf-time-control"><div class="rf-time-mode-buttons" role="group" aria-label="구매시간대 방식"><button id="rf_scheduled_time_toggle" type="button" class="rchan-btn active" aria-pressed="true" onclick="rfSetFreeTime(false)">시간지정</button><button id="rf_free_time_toggle" type="button" class="rchan-btn" aria-pressed="false" onclick="rfSetFreeTime(true)">자유시간</button></div>
              <div id="rf_time_range_control" class="rf-time-range"><button id="rf_window_start_button" type="button" class="rf-time-field" data-rf-time-trigger aria-haspopup="dialog" aria-expanded="false" onclick="rfOpenTimePicker('rf_window_start')">13:00</button><span class="rf-time-divider" aria-hidden="true">~</span><button id="rf_window_end_button" type="button" class="rf-time-field" data-rf-time-trigger aria-haspopup="dialog" aria-expanded="false" onclick="rfOpenTimePicker('rf_window_end')">18:00</button>
                <div id="rf_time_picker" class="rf-time-picker" role="dialog" aria-label="구매 시간 선택" hidden><div class="rf-time-picker-head"><strong id="rf_time_picker_title">구매 시작 시간</strong><button type="button" onclick="rfCloseTimePicker()" aria-label="시간 선택 닫기">×</button></div><div class="rf-time-picker-body"><div><span>시</span><div id="rf_time_picker_hours" class="rf-time-hour-grid"></div></div><div><span>분</span><div id="rf_time_picker_minutes" class="rf-time-minute-grid"></div></div></div></div>
              </div></div>
          </div>
        </div>
        <div class="rf-hrow"><span class="rf-hl">현금영수증</span>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;font-size:.76rem">
            <input type="checkbox" id="rf_cash_receipt_required" onchange="syncRecruitAutomaticBadges()" style="width:15px;height:15px;accent-color:var(--p,#007aff)">
            발행 필요 <span style="font-weight:600;color:var(--t3,#6a6a6f);font-size:.6875rem">카드와 구매 안내에 자동 표기</span>
          </label></div>
      </div>
      <div class="rf-hrow"><span class="rf-hl">팀채팅방 <span class="rform-req">*</span></span>
          <input id="rf_chat_url" type="url" class="rform-input" placeholder="https://open.kakao.com/..."></div>
      <div class="rf-hrow rf-parity-date-row" onclick="rfOpenStartDatePicker(event)"><span class="rf-hl">모집 시작일 <span class="rform-req">*</span></span><div class="rf-parity-date-control"><input id="rf_start_date" type="date" class="rform-input" onchange="onRecruitDatesChange()"><span id="rf_start_day" class="rf-date-day"></span></div></div>
      <div class="rf-hrow"><span class="rf-hl">주말 포함 여부</span><label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;font-size:.76rem"><input type="checkbox" id="rf_skip_weekends" style="width:15px;height:15px;accent-color:var(--p,#007aff)">주말 제외 <span style="font-weight:600;color:var(--t3,#6a6a6f);font-size:.6875rem">주말·공휴일에는 카드만 보이고 신청은 다음 진행일에 재개됩니다</span></label></div>
        </div>
      </div>

      <!-- 시안 순서: 연결·기본 다음에는 리뷰비·입금이 이어진다. -->
      <section class="rf-card rf-fee-card" data-sec="fee">
        <div class="rf-cb">
          <div class="rf-hrow"><span class="rf-hl">리뷰비</span><input id="rf_review_fee" type="number" class="rform-input" placeholder="예) 2500" min="0" step="100" oninput="renderFeeSchedule()"></div>
          <div class="rf-hrow"><span class="rf-hl">입금명</span><input id="rf_transfer_memo" type="text" class="rform-input" placeholder="예) 파우더망고" maxlength="8"></div>
          <div class="rf-hrow"><span class="rf-hl">이체은행</span><div><div id="rf_transfer_bank_btns" class="rf-inline-buttons"><button class="rchan-btn" data-group="transfer_bank" data-val="" onclick="selectRfBtn('transfer_bank',this)">자동</button><button class="rchan-btn" data-group="transfer_bank" data-val="hana" onclick="selectRfBtn('transfer_bank',this)">하나은행</button><button class="rchan-btn" data-group="transfer_bank" data-val="kbank" onclick="selectRfBtn('transfer_bank',this)">케이뱅크</button><button class="rchan-btn" data-group="transfer_bank" data-val="advertiser" onclick="selectRfBtn('transfer_bank',this)" title="업체가 페이백을 직접 보냅니다 — 업체 작업보드에 계좌가 보이고 우리 입금관리에서 빠집니다">업체입금</button><button class="rchan-btn" data-group="transfer_bank" data-val="split_kbank" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 케이뱅크 서식으로 잡힙니다">제품비 업체 · 리뷰비 케이</button><button class="rchan-btn" data-group="transfer_bank" data-val="split_hana" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 하나은행 서식으로 잡힙니다">제품비 업체 · 리뷰비 하나</button></div><input id="rf_transfer_bank" type="hidden"><div id="rf_transfer_bank_hint" class="rf-help">현금이체 → 하나은행 · 세금계산서 → 케이뱅크</div></div></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">기간별 리뷰비</span><div class="rf-fee-box"><label class="rf-fee-sw"><input type="checkbox" id="rf_fee_sched_on" onchange="onFeeScheduleToggle(this.checked)"> 기간별 리뷰비 사용</label><div id="rf_fee_sched_section" style="display:none"><div class="rf-fee-head"><span>적용 시작일</span><span>리뷰비(원)</span><span>메모</span><span></span></div><div id="rf_fee_rows"></div><button type="button" class="rchan-btn" onclick="addFeeRow()">+ 구간 추가</button><div id="rf_fee_summary"></div><div id="rf_fee_check"></div></div></div></div>
        </div>
      </section>

      <!-- 레거시(일반) 공고 안내 — 참여형이 꺼진 공고를 열었을 때만 보인다(신규는 참여형 기본) -->
      <div id="rf_legacy_note" class="rf-card rf-legacy" style="display:none">
        <div class="rf-cb" style="flex-direction:row;align-items:center;gap:10px;flex-wrap:wrap">
          <span style="flex:1;min-width:220px;font-size:.75rem;font-weight:600;color:#92400E">📜 레거시(일반) 공고 — 진행상품·모집 조건·작업내용 카드는 참여형 전용이라 표시되지 않습니다.</span>
          <button type="button" class="rchan-btn" onclick="rfLegacyConvert()" style="white-space:nowrap">⚡ 참여형으로 전환</button>
        </div>
      </div>
      <!-- 일반 공고도 리뷰타입·안내배지·썸네일 설정은 유지한다. 참여형일 때는 진행상품 안으로 이동한다. -->
      <div id="rf_legacy_product_settings_slot"></div>

      <!-- ═══ 📦 진행상품 · 옵션 (참여형 전용 · 표가 정원의 진실원본) ═══ -->
      <div class="rf-card" data-sec="prod" data-part-only style="display:none">
        <div class="rf-ch"><span class="rf-ct">📦 진행상품</span><span class="rf-cn">작업 종류를 먼저 고르세요 · 정원은 표에서 자동 산출</span>
          <button type="button" class="rchan-btn" id="rf_opt_addbtn" onclick="addOptRow()" style="font-size:.72rem;white-space:nowrap"><i class="fas fa-plus"></i> 상품 추가</button></div>
        <div class="rf-cb">
        <div id="rf_opt_wrap" class="rf-pm-none">
          <!-- 결정 277: 공고 전체 「옵션 없는/있는 작업」 스위치는 없앴다 — 상품 카드마다 정한다(실화면 rf_opt_wrap.rf-cards). -->
          <div id="rf_prod_mode_help" class="rf-prod-mode-help" data-mode="none">옵션 없이 진행하는 작업 1건 — 리뷰어는 옵션 선택 없이 바로 참여합니다.</div>
          <div class="rf-prod-head" data-pm="none">
            <span>상품명</span><span style="text-align:right">결제금액</span>
            <span style="text-align:right">총인원</span><span style="text-align:right">일건수</span><span></span>
          </div>
          <div class="rf-prod-head" data-pm="opt">
            <span></span><span>옵션명</span><span style="text-align:right">결제금액</span>
            <span style="text-align:right">옵션인원</span><span style="text-align:right">일건수</span><span></span>
          </div>
          <div id="rf_opt_rows"></div>
          <div id="rf_opt_summary" style="font-size:.6875rem;color:var(--t3,#6a6a6f);margin-top:4px"></div>
          <!-- 표에서 자동 생성되는 저장용 값(작업내용 원문·캠페인 정원) — 화면엔 표만 보인다 -->
          <textarea id="rf_wd_product" style="display:none"></textarea>
          <input id="rf_daily_limit" type="hidden" value="">
          <input id="rf_recruit_total" type="hidden" value="">
          <div id="rf_product_settings_slot"></div>
        </div>
        </div>
      </div>

      <!-- 이전 조건 위치는 렌더링하지 않는다. 활성 조건 템플릿은 작업내용 뒤에 있다. -->
      <template id="rf_legacy_condition_markup">
      <div class="rf-card" data-legacy-sec="cond" id="rf_part_section" style="display:none">
        <div class="rf-ch"><span class="rf-ct">📅 모집 조건</span><span class="rf-cn">언제 · 몇 명을 모으나 — 시트 일정이 인식되면 시트가 우선합니다</span></div>
        <div class="rf-cb">
          <div class="rf-grid2">
            <div class="rf-hrow"><span class="rf-hl">종료일 <span id="rf_deadline_day" style="font-weight:400;color:#6a6a6f"></span></span>
              <input id="rf_deadline" type="date" class="rform-input" onchange="onRecruitDatesChange()"></div>
          </div>
          <div id="rf_deadline_warn" style="display:none;font-size:.6875rem;font-weight:600;margin-top:4px"></div>
          <div class="rf-grid2" style="margin-top:8px">
            <div class="rf-hrow" style="margin:0"><span class="rf-hl">랜딩 URL</span>
              <input id="rf_landing_url" type="text" class="rform-input" placeholder="https:// — 링크유입일 때 [상품 페이지 열기]로 노출"></div>
          </div>
          <!-- ★ 098 이월 반영: 자동(기본=현행) / 보류 후 수동 반영 — 시안 frontend/docs/이월보류_수동반영_와이어프레임.html -->
          <div class="rf-hrow" style="margin:8px 0 0"><span class="rf-hl">모집이월 방식</span>
            <div>
              <input id="rf_carry_mode" type="hidden" value="auto">
              <div style="display:inline-flex;border:1px solid var(--border,#CBD5E1);border-radius:9px;overflow:hidden">
                <button type="button" id="rf_carry_auto" onclick="rfCarrySet('auto')" style="border:0;background:var(--p,#007aff);color:#fff;padding:6px 13px;font-size:.72rem;font-weight:600;cursor:pointer">자동 반영 (기본)</button>
                <button type="button" id="rf_carry_hold" onclick="rfCarrySet('hold')" style="border:0;background:var(--card,#fff);color:var(--t3,#64748B);padding:6px 13px;font-size:.72rem;font-weight:600;cursor:pointer">보류 후 수동 반영</button>
              </div>
              <div style="font-size:.6875rem;color:var(--t3,#6a6a6f);margin-top:4px">자동 = 미달분이 다음날 정원에 자동으로 얹힙니다 · 보류 = 쌓아두고 카드 ⏸ 칩·[📅 인원]에서 골라 반영</div>
              <div id="rf_carry_hold_note" style="display:none;margin-top:5px;background:#F5F3FF;border:1px solid #DDD6FE;border-radius:8px;padding:7px 10px;font-size:.6875rem;color:#5B21B6">⏸ 보류로 저장하면 자동 이월이 멈추고, 이미 자동 이월로 늘어나 있던 오늘 정원은 기본 일건수로 돌아가며 그만큼 보류로 이동합니다. 반영하지 않아도 물량은 사라지지 않습니다(총량까지 계속 모집 · 종료일만 뒤로).<br>※ 연결 탭의 구매일자로 일정이 잡히는 공고(시트 일정)는 정원을 시트가 정하므로 이 설정이 적용되지 않습니다 — 그때는 [📅 인원]에서 날짜별로 조절하세요.</div>
            </div>
          </div>
          <!-- 타계정 허용 — 색 박스 대신 같은 문법의 필드행(v2 통일) -->
          <div class="rf-grid2" style="margin-top:8px;align-items:start">
            <div class="rf-hrow rf-hrow-top" style="margin:0"><span class="rf-hl">타계정</span>
              <div>
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;font-size:.76rem">
                  <input type="checkbox" id="rf_multi_account" onchange="onMultiAccountToggle(this.checked)" style="width:15px;height:15px;accent-color:var(--p,#007aff)">
                  👥 타계정 허용 <span style="font-weight:600;color:var(--t3,#6a6a6f);font-size:.6875rem">— 명의당 1건</span>
                </label>
                <div id="rf_multi_section" style="display:none;margin-top:7px">
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                    <div><label class="rform-label">하루 한도 <span style="font-weight:400;color:#6a6a6f">(0=무제한)</span></label>
                      <input id="rf_multi_daily" type="number" min="0" class="rform-input" placeholder="예: 1" value="1" oninput="renderPartCheck()"></div>
                    <div><label class="rform-label">제한시간(분)</label>
                      <input id="rf_sub_ttl" type="number" min="1" class="rform-input" value="15"></div>
                  </div>
                  <div style="font-size:.6875rem;color:var(--t3,#6a6a6f);margin-top:4px">타계정 5개 보유 리뷰어는 하루 한도 1이면 5일에 걸쳐 참여합니다.</div>
                </div>
              </div></div>
          </div>
          <details style="margin-top:8px"><summary style="font-size:.74rem;font-weight:600;color:var(--t3,#6a6a6f);cursor:pointer">고급 설정 (참여 제한시간·마감 버퍼)</summary>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:6px">
              <div><label class="rform-label">참여 제한시간(분)</label><input id="rf_hold_ttl" type="number" min="5" class="rform-input" value="20"></div>
              <div><label class="rform-label">종료 전 신규참여 마감(분)</label><input id="rf_close_buffer" type="number" min="0" class="rform-input" value="10"></div>
            </div>
          </details>
        </div>
      </div>
      </template>

      <!-- 이전 리뷰비 카드 위치는 렌더링하지 않는다. 활성 행은 연결·기본 아래에 있다. -->
      <template id="rf_legacy_fee_markup">
      <div class="rf-card" data-legacy-sec="fee">
        <div class="rf-ch"><span class="rf-ct">💰 리뷰비 · 입금</span><span class="rf-cn">참여한 리뷰어에겐 참여 시점 금액이 영구 고정됩니다</span></div>
        <div class="rf-cb">
      <div class="rf-grid2">
        <div class="rf-hrow"><span class="rf-hl">리뷰비</span>
          <input id="rf_review_fee" type="number" class="rform-input" placeholder="예) 2500" min="0" step="100" oninput="renderFeeSchedule()"></div>
        <div class="rf-hrow"><span class="rf-hl">입금명</span>
          <input id="rf_transfer_memo" type="text" class="rform-input" placeholder="예) 파우더망고" maxlength="8"></div>
      </div>
      <!-- 이체은행(086) — 작업오더 '물건비' 수취방식에서 자동 판정(현금→하나 / 계산서→케이뱅크).
           [자동]으로 두면 계속 작업오더를 따라가고, 직접 고르면 그 값이 항상 우선한다. -->
      <div class="rf-hrow"><span class="rf-hl">이체은행</span>
        <div>
          <div style="display:flex;gap:6px;flex-wrap:wrap" id="rf_transfer_bank_btns">
            <button class="rchan-btn" data-group="transfer_bank" data-val="" onclick="selectRfBtn('transfer_bank',this)">🔄 자동</button>
            <button class="rchan-btn" data-group="transfer_bank" data-val="hana" onclick="selectRfBtn('transfer_bank',this)">🟩 하나은행</button>
            <button class="rchan-btn" data-group="transfer_bank" data-val="kbank" onclick="selectRfBtn('transfer_bank',this)">🟦 케이뱅크</button>
            <button class="rchan-btn" data-group="transfer_bank" data-val="advertiser" onclick="selectRfBtn('transfer_bank',this)" title="업체가 페이백을 직접 보냅니다 — 업체 작업보드에 계좌가 보이고 우리 입금관리에서 빠집니다">🏢 업체입금</button>
            <button class="rchan-btn" data-group="transfer_bank" data-val="split_kbank" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 케이뱅크 서식으로 잡힙니다">🏢 제품비 업체 · 리뷰비 케이</button>
            <button class="rchan-btn" data-group="transfer_bank" data-val="split_hana" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 하나은행 서식으로 잡힙니다">🏢 제품비 업체 · 리뷰비 하나</button>
          </div>
          <div id="rf_transfer_bank_hint" style="font-size:.6875rem;color:#6a6a6f;margin-top:4px">현금이체 → 하나은행 · 수수료(세금계산서) → 케이뱅크</div>
          <input id="rf_transfer_bank" type="hidden">
        </div></div>
      <!-- 기간별 리뷰비(082) — 날짜마다 다른 금액을 지급할 때만 켠다. 끄면(구간 0개) 위 '리뷰비' 한 값으로 종전과 동일 -->
      <div class="rf-fee-box">
        <label class="rf-fee-sw">
          <input type="checkbox" id="rf_fee_sched_on" onchange="onFeeScheduleToggle(this.checked)">
          📅 기간별 리뷰비
          <span style="font-weight:600;color:var(--t3,#6a6a6f);font-size:.6875rem">— 예) 7월 1,000원 · 8월 1,500원</span>
        </label>
        <div id="rf_fee_sched_section" style="display:none;margin-top:8px">
          <div class="rf-fee-head"><span>적용 시작일</span><span style="text-align:right">리뷰비(원)</span><span>메모(관리자만)</span><span></span></div>
          <div id="rf_fee_rows"></div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px">
            <button type="button" class="rchan-btn" style="font-size:.72rem" onclick="addFeeRow()"><i class="fas fa-plus"></i> 구간 추가</button>
            <div id="rf_fee_summary" style="font-size:.6875rem;color:var(--t3,#6a6a6f)"></div>
          </div>
          <div id="rf_fee_check" style="margin-top:6px"></div>
        </div>
      </div>
        </div>
      </div>

      <!-- ═══ 🛍 상품 정보 (리뷰타입·배지·URL·썸네일 — 레거시 공고에도 적용되는 상시 카드) ═══ -->
      </template>
      <template id="rf_legacy_product_markup">
      <section class="rf-product-settings" data-product-settings>
        <div class="rf-product-settings-head"><span>상품 설정</span></div>
        <div class="rf-cb">
      <!-- 리뷰타입 (★ 087) — 값 목록의 단일 출처는 server/src/utils/reviewType.js.
           data-val 은 **표준 key**라 서버 저장값과 그대로 왕복한다(라벨은 화면 표기 전용).
           ★ 참여형 전용 카드가 아닌 상시 카드에 둔다 — 레거시 공고도 리뷰타입을 지정해야 한다. -->
      <div class="rf-hrow"><span class="rf-hl">리뷰타입</span>
        <div>
          <div style="display:flex;gap:6px;flex-wrap:wrap" id="rf_review_type_btns">
            <button class="rchan-btn" data-group="review_type" data-val="" onclick="selectRfBtn('review_type',this)">자율리뷰</button>
            <button class="rchan-btn" data-group="review_type" data-val="photo" onclick="selectRfBtn('review_type',this)">📷 포토</button>
            <button class="rchan-btn" data-group="review_type" data-val="text" onclick="selectRfBtn('review_type',this)">📝 텍스트</button>
            <button class="rchan-btn" data-group="review_type" data-val="confirm" onclick="selectRfBtn('review_type',this)">✅ 구매확정</button>
            <button class="rchan-btn" data-group="review_type" data-val="star" onclick="selectRfBtn('review_type',this)">⭐ 별점</button>
            <button class="rchan-btn" data-group="review_type" data-val="mixed" onclick="selectRfBtn('review_type',this)">🧩 혼합</button>
          </div>
          <div id="rf_review_mix" style="display:none;margin-top:7px;padding:8px 9px;border:1px solid var(--border,#E2E8F0);border-radius:7px;background:var(--bg,#F8FAFC)">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;font-size:.72rem">
              <strong style="color:var(--t1,#1E293B)">리뷰 조합</strong>
              <span id="rf_review_mix_total" style="color:var(--t3,#64748B)">합계 0명 · 총인원 0명</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px">
              <label style="font-size:.6875rem;color:var(--t3,#64748B)">포토<input class="rform-input" data-mix-type="photo" type="number" min="0" inputmode="numeric" value="0" oninput="syncRecruitReviewTypeMix()" style="width:100%;height:28px;margin-top:3px;text-align:right"></label>
              <label style="font-size:.6875rem;color:var(--t3,#64748B)">텍스트<input class="rform-input" data-mix-type="text" type="number" min="0" inputmode="numeric" value="0" oninput="syncRecruitReviewTypeMix()" style="width:100%;height:28px;margin-top:3px;text-align:right"></label>
              <label style="font-size:.6875rem;color:var(--t3,#64748B)">구매확정<input class="rform-input" data-mix-type="confirm" type="number" min="0" inputmode="numeric" value="0" oninput="syncRecruitReviewTypeMix()" style="width:100%;height:28px;margin-top:3px;text-align:right"></label>
              <label style="font-size:.6875rem;color:var(--t3,#64748B)">별점<input class="rform-input" data-mix-type="star" type="number" min="0" inputmode="numeric" value="0" oninput="syncRecruitReviewTypeMix()" style="width:100%;height:28px;margin-top:3px;text-align:right"></label>
            </div>
          </div>
          <input id="rf_review_type" type="hidden">
        </div></div>
      <!-- 안내배지 -->
      <div class="rf-hrow rf-hrow-top"><span class="rf-hl">안내배지</span>
        <div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:6px" id="rf_badge_presets">
            <button class="rbadge-preset" onclick="addPresetBadge('3.3% 공제')">3.3% 공제</button>
            <button class="rbadge-preset" onclick="addPresetBadge('텍스트 제공')">텍스트 제공</button>
            <button class="rbadge-preset" onclick="addPresetBadge('옵션지정')">옵션지정</button>
            <button class="rbadge-preset" onclick="addPresetBadge('일반결제')">일반결제</button>
          </div>
          <div id="rf_badges_wrap"
            style="display:flex;flex-wrap:wrap;gap:6px;padding:7px 10px;border:1.5px solid var(--border,#E2E8F0);border-radius:8px;min-height:40px;cursor:text;align-items:center"
            onclick="document.getElementById('rf_badge_input').focus()">
            <input id="rf_badge_input" type="text" placeholder="배지 직접 입력 후 Enter"
              style="border:none;outline:none;font-size:.78rem;flex:1;min-width:100px;padding:2px 4px;background:transparent"
              onkeydown="handleBadgeInput(event)">
          </div>
        </div>
      </div>
      <!-- 상품 URL / 썸네일 -->
      <div class="rf-hrow rf-hrow-top"><span class="rf-hl">상품 메인 URL</span>
        <div>
          <div style="display:flex;gap:5px">
            <input id="rf_product_url" type="url" class="rform-input" placeholder="상품확인용 URL" style="flex:1;min-width:0">
            <button type="button" class="rchan-btn" onclick="fetchProductInfo()" style="white-space:nowrap"><i class="fas fa-cloud-download-alt"></i> 가져오기</button>
            <button type="button" class="rchan-btn" onclick="openRecruitProductUrl()" style="white-space:nowrap" title="상품 페이지를 새 탭에서 엽니다">열기</button>
          </div>
          <div style="font-size:.6875rem;color:var(--t4,#6a6a6f);margin-top:3px">가져오기: 네이버·올리브영 (쿠팡 제한적)</div>
          <input id="rf_thumbnail" type="hidden">
          <input id="rf_product_name" type="hidden">
          <input id="rf_price" type="hidden">
        </div></div>
      <div class="rf-hrow rf-hrow-top"><span class="rf-hl">공고 썸네일 URL</span>
        <div>
          <div style="display:flex;gap:5px">
            <input id="rf_thumb_url" type="url" class="rform-input" style="flex:1;min-width:0;font-size:.72rem" placeholder="이미지 주소 또는 복사한 이미지 붙여넣기">
            <button type="button" class="rchan-btn" onclick="fetchCampThumbFromUrl()" style="white-space:nowrap"><i class="fas fa-image"></i> 가져오기</button>
            <button type="button" class="rchan-btn" onclick="openRecruitProductUrl()" style="white-space:nowrap" title="상품 URL 바로가기" aria-label="상품 URL 바로가기">상품 열기</button>
          </div>
          <div style="font-size:.6875rem;color:var(--t3,#6a6a6f);margin-top:4px">이미지 주소를 붙여넣거나, 복사한 이미지를 입력창에 Ctrl+V 하세요.</div>
          <div style="display:flex;gap:8px;align-items:center;margin-top:6px">
            <input id="rf_thumb_file" type="file" accept="image/*" style="font-size:.7rem;flex:1;min-width:0" onchange="uploadCampThumb(this)">
            <img id="rf_thumb_preview" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="썸네일 미리보기" style="height:38px;border-radius:7px;border:1px solid var(--border,#E2E8F0);display:none">
          </div>
        </div></div>
        </div>
      </section>

      <!-- ═══ 📝 작업내용 (참여형 전용 — id=rf_work_section 을 카드 자체에 둬 기존 토글 계약 유지) ═══ -->
      <div class="rf-card" data-sec="work" id="rf_work_section" style="display:none">
        <div class="rf-ch"><span class="rf-ct">📝 작업내용</span><span class="rf-cn">참여한 리뷰어에게만 공개</span></div>
        <div class="rf-cb">
          <!-- ★ 세 칸 모두 같은 구조: [입력창][첨부 이미지 스트립] (rows=3 통일 — 칸마다 높이가 다르면
               오른쪽 썸네일 크기·[＋] 위치가 줄마다 달라진다). 스트립 동작은 index-recruit.js 의 _ig* 함수. -->
          <div id="rf_legacy_inflow_row" class="rf-hrow rf-hrow-top" hidden><span class="rf-hl">기존 공통 유입안내</span>
            <div><div id="rf_legacy_inflow" class="rf-legacy-inflow" aria-live="polite"></div>
              <div style="font-size:.6875rem;color:var(--t4,#6a6a6f);margin-top:3px">기존 공고 안내입니다. 새 공고는 상품·옵션별 유입가이드만 사용합니다.</div>
            </div></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">리뷰가이드</span>
            <div>
              <div class="ig-wrap">
                <textarea id="rf_wd_review" class="rform-input" rows="3" placeholder="별점/포토 비율 등"></textarea>
                <div class="ig-strip" id="rf_ig_review" tabindex="0" data-igf="review"></div>
                <input type="file" id="rf_igf_review" accept="image/*" multiple class="ig-file" onchange="igPickFiles('review',this)">
              </div>
              <div class="ig-msg" id="rf_igm_review"></div>
              <div id="rf_clean_review"></div>
            </div></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">특이사항</span>
            <div>
              <div class="ig-wrap">
                <textarea id="rf_wd_notes" class="rform-input" rows="3" placeholder="선택 — 참여한 리뷰어에게만 공개"></textarea>
                <div class="ig-strip" id="rf_ig_notes" tabindex="0" data-igf="notes"></div>
                <input type="file" id="rf_igf_notes" accept="image/*" multiple class="ig-file" onchange="igPickFiles('notes',this)">
              </div>
              <div class="ig-msg" id="rf_igm_notes"></div>
            </div></div>
        </div>
      </div>

      <!-- 모집 조건은 시안의 마지막 단계에 직접 렌더링한다. -->
      <section class="rf-card" data-sec="cond" id="rf_part_section" style="display:none">
        <div class="rf-ch"><span class="rf-ct">모집 조건</span></div>
        <div class="rf-cb">
          <div class="rf-hrow"><span class="rf-hl">종료일 <span id="rf_deadline_day"></span></span><input id="rf_deadline" type="date" class="rform-input" onchange="onRecruitDatesChange()"></div>
          <div id="rf_deadline_warn" class="rf-help" style="display:none"></div>
          <div class="rf-hrow"><span class="rf-hl">랜딩 URL</span><input id="rf_landing_url" type="text" class="rform-input" placeholder="링크유입 URL은 진행상품 URL에서 자동 제공됩니다"></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">모집이월 방식</span><div><input id="rf_carry_mode" type="hidden" value="auto"><div class="rf-inline-buttons"><button type="button" id="rf_carry_auto" class="rchan-btn active" onclick="rfCarrySet('auto')">자동 반영 (기본)</button><button type="button" id="rf_carry_hold" class="rchan-btn" onclick="rfCarrySet('hold')">보류 후 수동 반영</button></div><div id="rf_carry_hold_note" class="rf-help" style="display:none"></div></div></div>
          <div class="rf-hrow rf-hrow-top"><span class="rf-hl">다계정 허용</span><div><label class="rf-checkline"><input type="checkbox" id="rf_multi_account" onchange="onMultiAccountToggle(this.checked)"> 허용 <span>— 명의당 1건</span></label><div id="rf_multi_section" style="display:none"><div class="rf-inline-inputs"><label>하루 한도 <input id="rf_multi_daily" type="number" min="0" class="rform-input" value="1" oninput="renderPartCheck()"></label><label>제한시간 <input id="rf_sub_ttl" type="number" min="1" class="rform-input" value="15"></label></div></div></div></div>
          <details class="rf-advanced"><summary>고급 설정 (참여 제한시간·마감 버퍼)</summary><div class="rf-inline-inputs"><label>참여 제한시간 <input id="rf_hold_ttl" type="number" min="5" class="rform-input" value="20"></label><label>종료 전 신규참여 마감 <input id="rf_close_buffer" type="number" min="0" class="rform-input" value="10"></label></div></details>
        </div>
      </section>
      </template>

      <!-- 이전 게시 카드 마크업은 이전 배포와의 소스 비교용 비활성 템플릿이다.
           런타임 편집기는 위 최상단의 정적 행 템플릿만 렌더링한다. -->
      <template id="rf_legacy_publish_markup">
      <div class="rf-card rf-publish-card" data-sec="pub">
        <div class="rf-ch"><span class="rf-pinbadge">고정</span><span class="rf-ct">✅ 게시 · 자동 점검</span><span class="rf-cn">제목 · 유의사항 · 상태 — 저장 직전 확인</span></div>
        <div class="rf-cb">
      <div class="rf-hrow rf-title-row"><span class="rf-hl">공고 제목 <span class="rform-req">*</span></span>
        <div class="rf-title-control"><input id="rf_title" type="text" class="rform-input" placeholder="예) 쿠팡 립밤 리뷰 모집" maxlength="100"><div id="rf_status_buttons" class="rf-status-buttons"><button type="button" data-rf-status="draft" onclick="RecruitModal.setStatus('draft')">일시대기</button><button type="button" data-rf-status="active" onclick="RecruitModal.setStatus('active')">모집중</button><button type="button" data-rf-status="closed" onclick="RecruitModal.setStatus('closed')">마감</button></div></div></div>
      <div class="rf-hrow rf-hrow-top"><span class="rf-hl">유의사항</span>
        <div>
          <textarea id="rf_notes" class="rform-input" rows="2"
            placeholder="참여 전 모두에게 공개되는 짧은 안내만 — 예) 와우회원 전용 · 계정당 1회" style="resize:vertical"></textarea>
          <div style="font-size:.6875rem;color:var(--t4,#6a6a6f);margin-top:3px">공고 카드에 노출되는 안내문</div>
          <div id="rf_clean_notes"></div>
        </div></div>
      <div class="rf-grid2 rf-publish-legacy-fields">
        <div class="rf-hrow" style="display:none"><span class="rf-hl">상태</span>
          <select id="rf_status" class="rform-input" onchange="RecruitModal.syncStatusButtons()">
            <option value="draft">임시저장</option>
            <option value="active">모집중</option>
            <option value="closed">마감</option>
          </select></div>
        <div class="rf-hrow"><span class="rf-hl">모집인원<br><span style="font-weight:400;font-size:.6875rem">(레거시)</span></span>
          <input id="rf_max_slots" type="number" class="rform-input" placeholder="0=무제한" min="0" value="0"></div>
      </div>
      <!-- 게시 전 자동 점검 — 참여형 전용(레거시 공고엔 점검 항목이 없다) -->
      <div data-part-only class="rf-publish-check-note">자동 점검 결과는 왼쪽 하단에서 확인합니다.</div>
      <!-- 참여형 여부(기본 ON) — v2에서 스위치 UI 를 없앴다. 값은 이 hidden 체크박스가 계속 들고 있어
           저장 페이로드·서버 분기·프리필(index-recruit.js)이 전부 무변경으로 동작한다. -->
      <input type="checkbox" id="rf_participation" checked onchange="onParticipationToggle(this.checked)" style="display:none"><input type="hidden" id="rf_work_kind">
        </div>
      </div>
      </template>

    </div>
      </div></template><!-- /legacy rf-main -->
      <div class="rf-main rf-compact-main">
        <section class="editor">
          <div class="startup-setting-bar"><div><strong>작업 시작 설정</strong></div><div id="rf_startcheck" class="rf-startcheck" hidden></div><select id="rf_status" hidden onchange="RecruitModal.syncStatusButtons()"><option value="draft">임시저장</option><option value="active">모집중</option><option value="closed">마감</option></select></div>
          <div id="editorScroller" class="compact-editor-scroller" tabindex="0" aria-label="모집공고 수정 항목">
            <!-- 공고 창 시안 3차(결정 275 · 사용자 확정 2026-10-22) — 체험단 종류 → 리뷰오더 고유 항목 → 리뷰오더와 맞춰지는 항목(양방향) → 리뷰웹에서만 정하는 값.
                 ★ 칸의 화면 뒤 이름(id)·동작은 그대로다(프리필·저장·잠금이 그 이름으로 묶여 있다). 옮긴 것은 줄의 자리뿐. -->
            <div id="rf_kind_tabs" class="rf-kind-tabs" role="group" aria-label="체험단 종류(리뷰오더에서 정함)"><span data-kind="review" class="on">리뷰체험단</span><span data-kind="blog">블로그체험단</span><span data-kind="qna">Q&amp;A체험단</span><span data-kind="booking">네이버예약리뷰</span></div>
            <section class="section rf-order-own" data-sec="order">
              <div class="section-heading"><div><h3>리뷰오더 고유 항목</h3><span class="section-hint" id="rf_order_own_hint">리뷰오더에서 정한 값 · 연결된 공고에서는 보기 전용</span><span id="rf_order_deleted" class="rf-order-deleted" hidden></span></div></div>
              <div class="row-form">
                <div class="form-row" id="rf_start_date_row"><span class="form-label">모집 시작일 <em class="required">*</em></span><div class="form-control"><div id="rf_start_date_control" class="date-control"><input id="rf_start_date" type="date" onchange="onRecruitDatesChange()" tabindex="-1"><button id="rf_start_date_trigger" type="button" aria-haspopup="dialog" aria-expanded="false" onclick="rfToggleStartDateCalendar(event)"><span id="rf_start_date_text">날짜 선택</span><span id="rf_start_day">날짜 변경</span><i class="fas fa-calendar-alt" aria-hidden="true"></i></button><div id="rf_start_calendar" class="rf-start-calendar" role="dialog" aria-label="모집 시작일 선택" hidden></div></div></div></div>
                <div class="form-row" id="rf_order_manager_row" hidden><span class="form-label">리뷰오더 담당자</span><div class="form-control"><strong id="rf_order_manager"></strong><span class="tag">보기 전용</span></div></div>
              </div>
            </section>
            <section class="section rf-sync-box" data-sec="link" data-linked="0">
              <div class="section-heading"><div><h3>리뷰오더와 맞춰지는 항목</h3><span class="section-hint">연결된 공고는 여기서 바꾸면 리뷰오더가, 리뷰오더에서 바꾸면 여기가 바뀝니다</span></div><span class="rf-sync-badge" id="rf_sync_badge" hidden>양방향</span></div>
              <div id="rf_order_linkbar" class="rf-order-linkbar" hidden></div>
              <div class="rf-sync-sub" data-sec="prod" data-part-only>
                <div class="rf-sync-subhead"><span>진행상품</span><button type="button" class="product-add rchan-btn" id="rf_opt_addbtn" onclick="addOptRow()">+ 상품 추가</button></div>
              <div class="product-editor"><input id="rf_prod_mode" type="hidden" value="none"><div class="form-row"><span class="form-label">유입 방식 <small>작업오더 기준</small></span><div class="form-control"><div id="rf_inflow_type_ui" class="square-toggle"><button type="button" class="active" data-inflow="link" onclick="rfSetInflowType('link',this)">링크유입</button><button type="button" data-inflow="guide" onclick="rfSetInflowType('guide',this)">가이드유입</button></div><input id="rf_inflow_type_value" type="hidden" value="link"><span class="tag public">작업오더 연동 · 상품 페이지 열기</span></div></div><div class="row-form"><div class="form-row rf-review-type-row"><span class="form-label">리뷰 타입</span><div class="form-control"><div class="review-type-buttons"><div id="rf_review_type_btns" class="square-toggle"><button class="rchan-btn" data-group="review_type" data-val="" onclick="selectRfBtn('review_type',this)">자율리뷰</button><button class="rchan-btn" data-group="review_type" data-val="photo" onclick="selectRfBtn('review_type',this)">포토</button><button class="rchan-btn" data-group="review_type" data-val="text" onclick="selectRfBtn('review_type',this)">텍스트</button><button class="rchan-btn" data-group="review_type" data-val="confirm" onclick="selectRfBtn('review_type',this)">구매확정</button><button class="rchan-btn" data-group="review_type" data-val="star" onclick="selectRfBtn('review_type',this)">별점</button><button class="rchan-btn" data-group="review_type" data-val="mixed" onclick="selectRfBtn('review_type',this)">혼합</button></div><input id="rf_review_type" type="hidden"></div><div id="rf_mixed_review_composer" class="mixed-review-composer" hidden><div id="rf_review_mix"><div id="rf_review_mix_rows"></div><span id="rf_review_mix_total" hidden></span></div></div></div></div></div><div id="rf_order_distribution_row" class="form-row" hidden><span class="form-label">투입방식</span><div class="form-control"><strong id="rf_order_distribution"></strong><span class="tag">리뷰오더에서 정한 값 · 보기 전용</span></div></div><div id="rf_product_main_url" class="form-row product-main-url" hidden><label class="form-label" for="rf_product_url">상품메인 URL</label><div class="form-control"><input id="rf_product_url" type="url" inputmode="url" placeholder="https:// 상품 페이지 URL을 직접 입력하세요" oninput="syncRecruitProductMainUrl()"><button type="button" class="product-link-button" onclick="openRecruitProductUrl()" title="상품 페이지 열기" aria-label="상품 페이지 열기">열기</button></div></div><div id="rf_opt_wrap" class="rf-cards"><div id="rf_opt_rows"></div><div id="rf_opt_summary" class="product-summary"></div><div id="rf_quota_lock" class="rf-quota-lock" hidden></div><textarea id="rf_wd_product" hidden></textarea><input id="rf_daily_limit" type="hidden"><input id="rf_recruit_total" type="hidden"></div></div>
                <div class="form-row"><span class="form-label">공고 썸네일 URL</span><div class="form-control thumb-url-control"><input id="rf_thumb_url" type="url" placeholder="이미지 주소 또는 복사한 이미지 붙여넣기"><button type="button" class="product-link-button thumb-product-link" onclick="openRecruitProductUrl()" title="상품 URL 바로가기" aria-label="상품 URL 바로가기">상품 열기</button><input id="rf_thumb_file" type="file" accept="image/*" onchange="uploadCampThumb(this)"><span id="rf_thumb_preview_wrap" class="rf-thumb-preview-wrap" hidden><img id="rf_thumb_preview" alt="썸네일 미리보기"><span id="rf_thumb_preview_state">미리<br>보기</span></span></div></div>
                <div class="form-row thumb-guide-row"><span class="form-label">공고 썸네일 적용방법</span><div class="form-control">이미지 주소를 붙여넣거나, 복사한 이미지를 입력창에 Ctrl+V 하세요.</div></div>
              <input id="rf_landing_url" type="hidden"><input id="rf_thumbnail" type="hidden"><input id="rf_product_name" type="hidden"><input id="rf_price" type="hidden">
              </div>
              <div class="rf-sync-sub">
                <div class="rf-sync-subhead"><span>구매 · 배송</span></div>
                <div class="row-form">
                <div class="form-row"><span class="form-label">구매채널 <em class="required">*</em></span><div class="form-control"><div id="rf_channel_btns" class="square-toggle"><button class="rchan-btn" data-group="channel" data-val="쿠팡" onclick="selectRfBtn('channel',this)">쿠팡</button><button class="rchan-btn" data-group="channel" data-val="네이버" onclick="selectRfBtn('channel',this)">네이버</button><button type="button" class="rchan-btn" data-group="channel" data-val="네이버+쿠팡" onclick="selectRfBtn('channel',this)">네이버+쿠팡</button><button class="rchan-btn" data-group="channel" data-val="올리브영" onclick="selectRfBtn('channel',this)">올리브영</button><button class="rchan-btn" data-group="channel" data-val="카카오메이커스" onclick="selectRfBtn('channel',this)">카카오메이커스</button><button class="rchan-btn" data-group="channel" data-val="직접입력" onclick="selectRfBtn('channel',this)">직접입력</button></div><div id="rf_channel_custom_wrap" class="channel-custom-field" hidden><span class="channel-custom-label">직접입력 채널명</span><input id="rf_channel_custom" placeholder="예) 무신사, 브랜드 자사몰" aria-label="직접입력 구매채널명"><span class="channel-custom-hint">작업오더 값이 자동 반영되며 수정할 수 있습니다.</span></div><input id="rf_channel" type="hidden"></div></div>
                <div class="form-row"><span class="form-label">배송유형</span><div class="form-control"><select id="rf_delivery_type" hidden><option value="">선택 안 함</option><option value="실배송">실배송</option><option value="빈박스">빈박스</option><option value="택배발송대행">택배발송대행</option><option value="직접배송(가구 등)">직접배송(가구 등)</option><option value="회수">회수</option><option value="혼합">혼합</option></select><div id="rf_delivery_toggle" class="square-toggle"><button type="button" data-rf-delivery="실배송">실배송</button><button type="button" data-rf-delivery="빈박스">빈박스</button><button type="button" data-rf-delivery="택배발송대행">택배발송대행</button><button type="button" data-rf-delivery="직접배송(가구 등)">직접배송(가구 등)</button><button type="button" data-rf-delivery="회수">회수</button><button type="button" data-rf-delivery="혼합">혼합</button></div></div></div>
                <div class="form-row" id="rf_delivery_mix_row" hidden><span class="form-label">배송 조합 <em class="required">*</em></span><div class="form-control rf-dvmix"><label>실배송 <input id="rf_delivery_real_count" type="number" min="0" step="1" oninput="rfSyncDeliveryDetail()"></label><label>빈박스 <input id="rf_delivery_empty_count" type="number" min="0" step="1" oninput="rfSyncDeliveryDetail()"></label><strong id="rf_delivery_mix_state" class="rf-dvmix-state"></strong></div></div>
                <div class="form-row rf-local" id="rf_delivery_fee_row" hidden><span class="form-label">유형별 리뷰비 <em class="required">*</em></span><div class="form-control rf-dvmix"><label>실배송 <input id="rf_delivery_real_review_fee" type="number" min="0" step="100" placeholder="0" oninput="rfSyncDeliveryDetail()"><small>원</small></label><label>빈박스 <input id="rf_delivery_empty_review_fee" type="number" min="0" step="100" placeholder="1000" oninput="rfSyncDeliveryDetail()"><small>원</small></label><strong id="rf_delivery_fee_state" class="rf-dvmix-state">입금관리에서 행의 배송구분에 따라 적용됩니다.</strong></div></div>
                <div class="form-row" id="rf_recall_row" hidden><span class="form-label">회수 정보 <em class="required">*</em></span><div class="form-control rf-dvrecall"><input id="rf_recall_courier" placeholder="회수택배사 (예: CJ대한통운)" maxlength="60"><input id="rf_recall_product" placeholder="회수상품명칭 (예: OO선크림 30ml)" maxlength="120"></div></div>
                <div class="form-row"><span class="form-label">구매 시간대</span><div class="form-control"><input id="rf_time_range" type="hidden" value=""><input id="rf_window_start" type="hidden" value=""><input id="rf_window_end" type="hidden" value=""><div class="rf-time-control"><div class="rf-time-mode-buttons" role="group" aria-label="구매시간대 방식"><button id="rf_scheduled_time_toggle" type="button" class="rchan-btn active" aria-pressed="true" onclick="rfSetFreeTime(false)">시간지정</button><button id="rf_free_time_toggle" type="button" class="rchan-btn" aria-pressed="false" onclick="rfSetFreeTime(true)">자유시간</button></div><div id="rf_time_range_control" class="rf-time-range"><button id="rf_window_start_button" type="button" class="rf-time-field" data-rf-time-trigger aria-haspopup="dialog" aria-expanded="false" onclick="rfOpenTimePicker('rf_window_start')">13:00</button><span class="rf-time-divider" aria-hidden="true">~</span><button id="rf_window_end_button" type="button" class="rf-time-field" data-rf-time-trigger aria-haspopup="dialog" aria-expanded="false" onclick="rfOpenTimePicker('rf_window_end')">18:00</button><div id="rf_time_picker" class="rf-time-picker" role="dialog" aria-label="구매 시간 선택" hidden><div class="rf-time-picker-head"><strong id="rf_time_picker_title">구매 시작 시간</strong><button type="button" onclick="rfCloseTimePicker()" aria-label="시간 선택 닫기">×</button></div><div class="rf-time-picker-body"><div><span>시</span><div id="rf_time_picker_hours" class="rf-time-hour-grid"></div></div><div><span>분</span><div id="rf_time_picker_minutes" class="rf-time-minute-grid"></div></div></div></div></div></div></div></div>
                <div class="form-row"><label class="form-label" for="rf_required_delivery_memo">필수 배송메세지</label><div class="form-control"><input id="rf_required_delivery_memo" maxlength="30" placeholder="예) 00 — 구매캡처 배송메세지에 이 글자가 없으면 구매양식 제출을 막습니다 · 비우면 확인 안 함" title="결정 260: 적어 두면 구매캡처에서 읽은 배송메세지에 이 글자가 없을 때 구매양식 제출을 막습니다(두 번째부터는 직원 확인 요청으로 받고 작업보드에 🚩)." autocomplete="off"></div></div>
                <div class="form-row" id="rf_shipping_row"><span class="form-label">배송비 조건</span><div class="form-control"><input id="rf_shipping_fee_type" type="hidden" value=""><div id="rf_shipping_toggle" class="square-toggle" role="group" aria-label="배송비 조건"><button type="button" class="active" data-shipping="" onclick="rfSetShippingFeeType('',this)">미설정</button><button type="button" data-shipping="free" onclick="rfSetShippingFeeType('free',this)">무료</button><button type="button" data-shipping="paid" onclick="rfSetShippingFeeType('paid',this)">유료</button></div><input id="rf_shipping_fee" type="number" min="0" step="1" inputmode="numeric" placeholder="금액(선택)" aria-label="유료 배송비 금액" hidden style="max-width:120px"><span class="tag public" title="구매캡처 결제금액 = 상품금액 + 배송비. 유료 금액을 적으면 캡처에서 배송비 줄이 잘렸을 때 그 금액을 더하고, 화면 배송비와 다르면 작업보드에 🚩로 알립니다.">작업오더 연동 · 결제금액 계산에 쓰임</span></div></div>
                <div class="form-row" id="rf_agreed_coupon_row"><span class="form-label">사전 협의 쿠폰</span><div class="form-control"><input id="rf_agreed_coupon" type="hidden" value=""><div id="rf_coupon_toggle" class="square-toggle" role="group" aria-label="사전 협의 쿠폰"><button type="button" class="active" data-coupon="" onclick="rfSetAgreedCoupon('',this)">미설정</button><button type="button" data-coupon="none" onclick="rfSetAgreedCoupon('none',this)">없음</button><button type="button" data-coupon="has" onclick="rfSetAgreedCoupon('has',this)">있음</button></div><span class="tag public" title="「있음」이면 구매캡처의 쿠폰·즉시할인 금액을 결제금액에서 뺍니다. 공고 1인 결제금액은 쿠폰 적용 후 금액으로 적으세요.">「있음」이면 쿠폰 금액을 뺌</span></div></div>
                <div class="form-row" id="rf_min_blog_grade_row" style="display:none"><label class="form-label" for="rf_min_blog_grade">최소 블로그 등급(블덱스 기준)</label><div class="form-control"><select id="rf_min_blog_grade" class="rform-input" style="width:auto;min-width:150px" aria-label="최소 블로그 등급(블덱스 기준)"><option value="">기준 없음</option></select><span class="tag public" title="결정 508: 이 등급보다 낮게 기록된 블로거는 승인 큐에 「등급 미달」로 표시됩니다. 승인은 막지 않고(확인창 후 허용), [등급 미달로 반려]로 한 번에 반려할 수 있어요. 등급은 블덱스의 자체 지수를 기준으로 직원이 기록합니다.">블로그체험단 전용 · 낮은 등급은 승인 큐에 표시만 해요</span></div></div>
                <div class="form-row"><span class="form-label">주말 포함 여부</span><div class="form-control"><input type="checkbox" id="rf_skip_weekends" hidden><div id="rf_skip_weekends_toggle" class="square-toggle"><button type="button" data-weekend="include" onclick="rfSetWeekendPolicy(false,this)">주말 포함</button><button type="button" data-weekend="exclude" onclick="rfSetWeekendPolicy(true,this)">주말 제외</button></div><span class="tag public" id="weekendNotice">주말·공휴일 카드 노출 · 신청 차단</span></div></div>
                </div>
              </div>
              <div class="rf-sync-sub">
                <div class="rf-sync-subhead"><span>리뷰 · 작업내용</span></div>
                <div class="row-form">
                <div class="form-row"><label class="form-label" id="rf_review_fee_label" for="rf_review_fee">리뷰비</label><div class="form-control"><input id="rf_review_fee" type="number" min="0" step="100" oninput="renderFeeSchedule()"></div></div>
                <div class="form-row" id="rf_blog_fast_bonus_row" style="display:none"><span class="form-label">빠른 포스팅 추가금</span><div class="form-control"><div id="rf_bfb_rows" class="rf-bfb-rows"></div><div class="rf-bfb-foot"><button type="button" id="rf_bfb_add" class="rchan-btn" onclick="rfBfbAdd()">＋ 단계 추가</button><span class="tag public" title="결정 521: 구매 날짜(승인할 때 정한 날) 다음 날부터 N일 안에 포스팅(리뷰 제출)하면 원고료에 더해 한 번에 입금됩니다. 여러 단계를 채우면 가장 큰 금액 하나만 받고, 모든 단계를 넘기면 추가금은 없습니다(원고료는 그대로). 신청한 시점의 표가 그 신청에 고정됩니다.">블로그체험단 전용 · 비워 두면 추가금 없음</span></div><div id="rf_bfb_err" class="rf-bfb-err" role="alert" aria-live="polite"></div></div></div>
                <div class="form-row tall" id="rf_blog_guide_row" style="display:none"><span class="form-label">블로그 가이드</span><div class="form-control"><label class="rf-bg-on"><input type="checkbox" id="rf_bg_on" onchange="rfBgToggle()"> 이 공고에 블로그 가이드를 쓴다 <span class="tag public" title="결정 522: 켜면 블로거 화면 3곳(공고 상세·승인 안내·리뷰 제출 창)에 가이드가 보이고, 제출된 포스팅 글을 서버가 자동 점검해 직원 작업보드 그 줄에 결과를 표시합니다. 제출은 막지 않습니다. 미달·확인 필요인 줄은 직원이 [확인 완료]를 누를 때까지 입금이 보류됩니다. 끄면 점검도 보류도 없습니다.">블로그체험단 전용 · 끄면 점검 없음</span></label>
                  <div id="rf_bg_fields" class="rf-bg-fields" hidden>
                    <div class="rf-bg-line"><label for="rf_bg_main">메인 키워드</label><input id="rf_bg_main" class="rform-input" type="text" maxlength="40" placeholder="제목에 꼭 들어갈 말" oninput="rfBgTouch()"></div>
                    <div class="rf-bg-line"><label for="rf_bg_subs">서브 키워드</label><input id="rf_bg_subs" class="rform-input" type="text" placeholder="본문에 넣을 말 · 쉼표로 구분(최대 10개)" oninput="rfBgTouch()"></div>
                    <div class="rf-bg-line"><label for="rf_bg_photos">사진 수</label><input id="rf_bg_photos" class="rform-input rf-bg-num" type="number" min="0" max="100" step="1" placeholder="10" oninput="rfBgTouch()"><span class="rf-bg-unit">장 이상</span><label for="rf_bg_chars" class="rf-bg-l2">글자 수</label><input id="rf_bg_chars" class="rform-input rf-bg-num" type="number" min="0" max="20000" step="100" placeholder="1000" oninput="rfBgTouch()"><span class="rf-bg-unit">자 이상(공백 제외)</span></div>
                    <div class="rf-bg-line rf-bg-checks"><label><input type="checkbox" id="rf_bg_video" onchange="rfBgTouch()"> 동영상/움짤 필수</label><label><input type="checkbox" id="rf_bg_link" onchange="rfBgTouch()"> 구매처 링크 필수</label><label><input type="checkbox" id="rf_bg_ad" onchange="rfBgTouch()"> 광고 표시 문구 필수</label></div>
                    <div class="rf-bg-line"><label for="rf_bg_memo">메모</label><textarea id="rf_bg_memo" class="rform-input" rows="2" maxlength="500" placeholder="블로거에게 보여 줄 추가 안내(선택)" oninput="rfBgTouch()"></textarea></div>
                    <div id="rf_bg_err" class="rf-bfb-err" role="alert" aria-live="polite"></div>
                  </div></div></div>
                </div>
                <div class="row-form rf-sync-work" data-part-only>
                <div id="rf_legacy_inflow_row" class="form-row tall" hidden><span class="form-label">기존 공통 유입안내</span><div class="form-control"><div id="rf_legacy_inflow" class="rf-legacy-inflow" aria-live="polite"></div><div class="rf-legacy-inflow-note">기존 공고 안내입니다. 새 공고는 상품·옵션별 유입가이드만 사용합니다.</div></div></div>
                <div class="form-row tall"><span class="form-label">리뷰 가이드</span><div class="form-control"><div class="work-compose"><textarea id="rf_wd_review" class="rform-input"></textarea><div id="rf_ig_review" class="work-image-strip ig-strip" data-igf="review"></div><input id="rf_igf_review" class="ig-file" type="file" accept="image/*" multiple onchange="igPickFiles('review',this)"></div><div id="rf_igm_review"></div><div id="rf_clean_review"></div></div></div>
                <div class="form-row tall"><span class="form-label">특이사항</span><div class="form-control"><div class="work-compose"><textarea id="rf_wd_notes" class="rform-input"></textarea><div id="rf_ig_notes" class="work-image-strip ig-strip" data-igf="notes"></div><input id="rf_igf_notes" class="ig-file" type="file" accept="image/*" multiple onchange="igPickFiles('notes',this)"></div><div id="rf_igm_notes"></div></div></div>
                </div>
              </div>
            </section>
            <section class="section rf-public-settings" data-sec="pub">
              <div class="section-heading"><div><h3>리뷰웹에서만 정하는 값</h3><span class="section-hint">리뷰오더에는 없는 값입니다</span></div></div>
              <div class="title-control-bar"><label class="title-control-label" for="rf_title"><span>공고 제목</span><input id="rf_title" type="text" placeholder="예) 쿠팡 립밤 리뷰 모집" maxlength="100"></label></div>
              <div class="row-form">
                <div class="sheetless-compat-fields" hidden><select id="rf_linked_campaign" onchange="onLinkedCampaignChange(this)"><option value="">① 캠페인(시트) 선택</option></select><select id="rf_linked_tab" onchange="onLinkedTabChange(this)" disabled><option value="">② 탭 선택 (시트 먼저)</option></select><div id="rf_linked_campaign_reference"></div><div id="rf_linked_tab_reference"></div></div>
                <div id="rf_linked_tab_info" hidden><span id="rf_linked_tab_text"></span></div><div id="rf_work_order_link_info" hidden></div><div id="rf_linked_tab_note" style="display:none"></div>
                <div class="form-row"><span class="form-label">리뷰웹 담당자 <em class="required">*</em></span><div class="form-control"><div id="rf_manager_btns" class="choice-set"><button class="choice rchan-btn" data-group="manager" data-val="만두" onclick="selectRfBtn('manager',this)">만두</button><button class="choice rchan-btn" data-group="manager" data-val="망고" onclick="selectRfBtn('manager',this)">망고</button></div><input id="rf_manager" type="hidden"></div></div>
                <div class="form-row"><span class="form-label">현금영수증</span><div class="form-control"><input type="checkbox" id="rf_cash_receipt_required" hidden><button type="button" id="rf_cashrcpt_toggle" class="switch-button" aria-pressed="false" onclick="rfToggleCashReceipt()"><span aria-hidden="true"></span></button><strong id="rf_cash_receipt_state">발행 안 함</strong><span class="tag" id="rf_cash_receipt_note">참여자에게 미노출</span></div></div>
                <div class="form-row"><label class="form-label" for="rf_transfer_memo">입금명</label><div class="form-control"><input id="rf_transfer_memo" maxlength="8"></div></div>
                <div class="form-row"><span class="form-label">이체은행</span><div class="form-control"><div style="display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-width:0;width:100%"><div id="rf_transfer_bank_btns" class="choice-set"><button class="choice rchan-btn" data-group="transfer_bank" data-val="" onclick="selectRfBtn('transfer_bank',this)">자동</button><button class="choice rchan-btn" data-group="transfer_bank" data-val="hana" onclick="selectRfBtn('transfer_bank',this)">하나은행</button><button class="choice rchan-btn" data-group="transfer_bank" data-val="kbank" onclick="selectRfBtn('transfer_bank',this)">케이뱅크</button><button class="choice rchan-btn" data-group="transfer_bank" data-val="advertiser" onclick="selectRfBtn('transfer_bank',this)" title="업체가 페이백을 직접 보냅니다 — 업체 작업보드에 계좌가 보이고 우리 입금관리에서 빠집니다">업체입금</button><button class="choice rchan-btn" data-group="transfer_bank" data-val="split_kbank" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 케이뱅크 서식으로 잡힙니다">제품비 업체 · 리뷰비 케이</button><button class="choice rchan-btn" data-group="transfer_bank" data-val="split_hana" onclick="selectRfBtn('transfer_bank',this)" title="제품비는 업체가 보내고 입금일을 기록합니다 — 우리 입금관리에는 리뷰비만 하나은행 서식으로 잡힙니다">제품비 업체 · 리뷰비 하나</button></div><div id="rf_transfer_bank_adv" class="rf-help" hidden style="color:#B3382E;line-height:1.5"></div></div><input id="rf_transfer_bank" type="hidden"></div></div>
                <div class="form-row"><span class="form-label">기간별 리뷰비</span><div class="form-control"><input type="checkbox" id="rf_fee_sched_on" hidden><button type="button" id="rf_fee_sched_toggle" class="switch-button" aria-pressed="false" onclick="rfToggleFeeSchedule()"><span aria-hidden="true"></span></button><strong id="feeScheduleState">사용 안 함</strong></div></div>
                <div id="rf_fee_sched_section" class="fee-schedule" style="display:none"><div class="fee-schedule-inner"><div class="fee-schedule-box"><div class="fee-head"><span>적용 시작일</span><span>리뷰비</span><span>메모</span><span></span></div><div id="rf_fee_rows"></div><button type="button" class="fee-add rchan-btn" onclick="addFeeRow()">+ 리뷰비 구간 추가</button><div id="rf_fee_summary"></div><div id="rf_fee_check"></div></div></div></div>
                <div class="form-row"><span class="form-label">팀채팅방</span><div class="form-control"><input type="checkbox" id="rf_chat_enabled" hidden><button type="button" id="rf_chat_toggle" class="switch-button" aria-pressed="false" onclick="rfToggleChatRoom()"><span aria-hidden="true"></span></button><strong id="rf_chat_state">사용안함</strong><div id="rf_chat_url_wrap" class="rf-chat-url-field" hidden><input id="rf_chat_url" type="url" placeholder="팀채팅방 URL을 입력하세요" aria-label="팀채팅방 URL"></div></div></div>
                <div class="form-row"><span class="form-label">참여 방식</span><div class="form-control"><input type="checkbox" id="rf_multi_account" hidden><div id="rf_multi_account_toggle" class="square-toggle"><button type="button" data-multi="off" onclick="rfSetMultiAccount(false,this)" title="본계정·타계정 이름 중 하나로 한 사람당 한 번 참여">1인 1회</button><button type="button" data-multi="on" onclick="rfSetMultiAccount(true,this)" title="명의마다 한 번씩 여러 명의로 참여">타계정 허용</button></div><div id="rf_multi_section" class="rf-multi-limit" hidden><label for="rf_multi_daily">하루 한도</label><input id="rf_multi_daily" type="number" min="0" step="1" inputmode="numeric" value="1" aria-label="타계정 하루 한도" oninput="renderPartCheck()"><span>계정</span><input id="rf_sub_ttl" type="hidden" value="15"></div></div></div>
                <div class="form-row repurchase-row"><span class="form-label">재참여 제한 <small>관리자 전용</small></span><div class="form-control repurchase-control"><input id="rf_repurchase_days" type="hidden" value="14"><div id="rf_repurchase_days_toggle" class="square-toggle"><button type="button" data-repurchase-days="7" onclick="rfSetRepurchaseDays(7,this)">7일</button><button type="button" data-repurchase-days="14" onclick="rfSetRepurchaseDays(14,this)">14일</button><button type="button" data-repurchase-days="21" onclick="rfSetRepurchaseDays(21,this)">21일</button><button type="button" data-repurchase-days="custom" onclick="rfSetRepurchaseDays('custom',this)">직접입력</button><button type="button" data-repurchase-days="0" onclick="rfSetRepurchaseDays(0,this)">제한 없음</button></div><label id="rf_repurchase_custom_wrap" class="repurchase-custom" hidden><input id="rf_repurchase_custom_days" type="number" min="1" max="365" step="1" inputmode="numeric" oninput="rfSetRepurchaseCustomDays(this)"><span>일</span></label><span class="tag">관리자 전용</span><p id="rf_repurchase_help" class="repurchase-help">구매양식 제출 시각부터 14일 · 같은 작업과 참여자 전화번호 기준</p></div></div>
                <div class="form-row"><span class="form-label">모집이월 방식</span><div class="form-control"><input id="rf_carry_mode" type="hidden" value="auto"><input id="rf_carry_strategy" type="hidden" value="extend"><div class="square-toggle carry-strategy"><button type="button" id="rf_carry_next" onclick="rfCarrySet('next')">다음날에 더하기</button><button type="button" id="rf_carry_spread" onclick="rfCarrySet('spread')">남은 날에 나눠담기</button><button type="button" id="rf_carry_extend" onclick="rfCarrySet('extend')">종료일 뒤에 붙이기</button></div><span class="tag public" id="rf_carry_strategy_note">기본</span></div></div>

                <div id="rf_photo_rows" hidden style="display:none">
                <div class="form-row"><span class="form-label">포토 사진</span><div class="form-control" style="display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center"><strong id="rf_photo_sum" class="pbw-rowsum" style="flex:0 0 auto">사진 없음</strong><span id="rf_photo_hint" class="pbw-rowhint" style="flex:1 1 170px;min-width:0"></span><button type="button" id="rf_photo_open" class="pbw-rowbtn" style="flex:0 0 auto" onclick="PhotoBundles.open()">사진 추가 · 묶음 확인</button></div></div>
                <div class="form-row"><span class="form-label">업체제공 이미지 사용</span><div class="form-control" style="display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center"><input id="rf_photo_use" type="hidden" value="0"><div id="rf_photo_use_toggle" class="square-toggle" style="flex:0 0 auto;white-space:nowrap" aria-label="업체제공 이미지 사용"><button type="button" data-photo-use="0" onclick="rfPhotoSetUse(false,this)">안 함</button><button type="button" data-photo-use="1" onclick="rfPhotoSetUse(true,this)">사용</button></div><span class="tag" style="flex:1 1 150px;min-width:0;white-space:normal">기본 안 함 · 사진을 올리면 자동으로 켜져요</span></div></div>
                <div class="form-row"><span class="form-label">업체제공 이미지 첨부기한</span><div class="form-control" style="display:block"><div style="display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center"><input id="rf_photo_wait" type="hidden" value="3"><div id="rf_photo_wait_toggle" class="square-toggle" style="flex:0 0 auto;white-space:nowrap;max-width:100%" aria-label="업체제공 이미지 첨부기한(일)"><button type="button" data-photo-wait="3" onclick="rfPhotoSetWait(3,this)">3일</button><button type="button" data-photo-wait="5" onclick="rfPhotoSetWait(5,this)">5일</button><button type="button" data-photo-wait="7" onclick="rfPhotoSetWait(7,this)">7일</button></div><span class="tag" id="rf_photo_wait_tag">기본 3일</span></div><p class="pbw-rowhelp">리뷰어에게 분배할 이미지가 모자랄 때, 업체가 보내줄 기한이에요.<br>설정기간 초과시, 텍스트 자율리뷰 작성가능으로 자동적용 됩니다.</p></div></div>
                </div>
                <div class="form-row" data-part-only><label class="form-label" for="rf_classify_candidates">분류 후보</label><div class="form-control"><input id="rf_classify_candidates" maxlength="200" placeholder="예) 피치, 레몬, 스트로베리 — 구매캡처 옵션 글자로 작업보드 「분류」 칸을 채웁니다 · 비우면 사용 안 함" title="결정 383: 옵션 없는 택1 공고에서 리뷰어가 낸 구매캡처의 옵션 글자에 후보가 하나만 보이면 작업보드 「분류」 칸에 적습니다. 못 읽으면 빈칸(미분류)으로 두고, 직원이 고친 값은 덮지 않습니다. 옵션이 둘 이상인 공고에는 쓰지 않습니다." autocomplete="off"></div></div>
                <div class="form-row tall" data-part-only><span class="form-label">안내배지</span><div class="form-control"><div class="badge-field"><div id="rf_badge_presets" class="badge-presets"><button type="button" onclick="addPresetBadge('3.3% 공제')">+ 3.3% 공제</button><button type="button" onclick="addPresetBadge('텍스트 제공')">+ 텍스트 제공</button><button type="button" onclick="addPresetBadge('옵션지정')">+ 옵션지정</button><button type="button" onclick="addPresetBadge('일반결제')">+ 일반결제</button></div><div id="rf_badges_wrap" class="badge-wrap" onclick="document.getElementById('rf_badge_input').focus()"><input id="rf_badge_input" placeholder="배지 직접 입력 후 Enter" onkeydown="handleBadgeInput(event)"></div></div></div></div>
              </div>
              <input id="rf_deadline" type="hidden"><input id="rf_deadline_day" type="hidden"><input id="rf_deadline_warn" type="hidden"><input id="rf_max_slots" type="hidden" value="0"><input id="rf_close_buffer" type="hidden" value="10"><input id="rf_hold_ttl" type="hidden" value="20">
            </section>
            <input type="checkbox" id="rf_participation" checked onchange="onParticipationToggle(this.checked)" hidden><input type="hidden" id="rf_work_kind">
          </div>
          <footer class="footer modal-footer"><span class="footer-copy">필수 항목을 확인하면 게시할 수 있습니다.</span><div><button type="button" class="btn" onclick="closeRecruitModal()">취소</button><button type="button" id="recruitSaveBtnInline" class="rf-savebtn" onclick="saveRecruitPost()">변경 저장</button></div></footer>
        </section>
      </div><!-- /rf-compact-main -->

      <!-- 우측 고정 미리보기 — 왼쪽에서 값을 고치면 여기가 바로 따라 그려진다 -->
      <aside class="rf-side">
    <!-- ── 실시간 미리보기 패널 ── -->
    <div id="rf_preview_section" style="display:flex;flex-direction:column;flex:1;min-height:0;margin:0 14px">
      <div style="padding:10px 0 4px;text-align:center;font-size:.8rem;font-weight:600;color:var(--p,#007aff)">
        <i class="fas fa-eye"></i> 미리보기
      </div>
      <div id="rf_preview_area" style="padding:0 0 14px;flex:1;min-height:0;overflow-y:auto">
        <!-- ★ 결정 558 — 휴대폰 틀. 이 안의 작은 창(iframe)이 리뷰어 화면(campaign.html)의 모양을 그대로 읽어
             폭 390 으로 그린 뒤 칸 폭에 맞춰 줄여 보인다(js/index-recruit.js 의 _rfPv 함수들).
             준비되는 동안(길어야 2.5초)은 빈 틀이 보이고, 못 세우면 아래 옛 미리보기(#rf_preview_legacy)가 그대로 보인다(fail-open). -->
        <div id="rf_preview_phone" class="rfpv-phone" hidden><div class="rfpv-screen"><iframe id="rf_preview_frame" title="리뷰어 화면 미리보기" scrolling="no"></iframe></div></div>
        <div id="rf_preview_legacy">
        <!-- 홈·목록에서 리뷰어가 실제로 보는 카드 — campaign-cards.js의 같은 렌더러(cardHtml)로 그려
             제목·채널·배송유형·리뷰비·안내배지·구매시간대·썸네일을 고치면 여기가 바로 따라 그려진다. -->
        <div style="font-size:.6875rem;color:var(--t4,#6a6a6f);text-align:center;margin-bottom:6px">
          <i class="fas fa-th-large"></i> 홈·목록에서 보이는 카드
        </div>
        <!-- 결정 560 — inert: 미리보기 카드는 보기만 한다(마우스·키보드 초점·Enter 모두 막는다). 카드의 링크·onclick 은 화면을 떠난다. -->
        <div id="rf_preview_listcard" inert style="max-width:340px;margin:0 auto 16px;pointer-events:none"></div>
        <div style="font-size:.6875rem;color:var(--t4,#6a6a6f);text-align:center;margin-bottom:8px">
          <i class="fas fa-mobile-alt"></i> 리뷰어가 참여한 뒤 실제로 보는 화면
        </div>
        <!-- 실제 리뷰어 페이지(campaign.html)와 동일한 공용 렌더러(js/campaign-workdetail.js)로 그린다.
             모형이 아니라 같은 코드라서 화면이 어긋나지 않는다. -->
        <div style="background:#F0F2FA;border-radius:16px;padding:12px;max-width:400px;margin:0 auto">
          <div style="display:flex;align-items:center;gap:10px;background:#FEF3C7;border:1.5px solid #F59E0B;
                      border-radius:12px;padding:10px 14px;margin-bottom:12px">
            <span style="flex:1;font-size:.78rem;font-weight:600;color:#92400E">⏳ 구매양식 제출까지</span>
            <span style="font-size:1.15rem;font-weight:700;color:#92400E" id="rf_prev_ttl">15:00</span>
          </div>
          <div id="rf_preview_card"></div>
          <div style="background:#fff;border:1px solid #007aff;border-radius:14px;padding:14px">
            <div style="font-size:.78rem;font-weight:700;color:#0066cc;margin-bottom:8px">🧾 구매양식 — 구매를 마친 뒤 여기서 바로 제출</div>
            <div style="border:1px dashed #C7D2E3;border-radius:10px;padding:18px;text-align:center;font-size:.74rem;color:#6a6a6f">
              연결된 시트의 구매양식이 이 자리에 표시됩니다
            </div>
          </div>
        </div>
        </div><!-- /rf_preview_legacy -->
        <!-- 직원이 누르는 단추 — 휴대폰 틀 밖(틀 안은 리뷰어가 보는 것만). 편집 중 + 참여형일 때만 보인다. -->
        <button type="button" id="rf_preview_full" class="rfpv-full" style="display:none">전체 화면으로 보기 (참여 전 → 작업가이드 → 제출완료)</button>
      </div>
    </div>
      </aside>
    </div><!-- /rf-split -->
    <div class="modal-footer" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px;border-top:1px solid var(--border,#E2E8F0)">
      <button onclick="closeRecruitModal()"
        style="padding:8px 18px;border:1.5px solid var(--border,#E2E8F0);border-radius:8px;background:#fff;color:var(--t2,#475569);font-size:.82rem;cursor:pointer;font-weight:600">취소</button>
      <button type="button" id="recruitSaveBtn" class="rf-savebtn" onclick="saveRecruitPost()">
        <i class="fas fa-save"></i> 저장
      </button>
    </div>
  </div>
</div>`;

  // 모달 전용 CSS — 마크업과 한 벌이라 같이 옮겼다(admin.html 에 남겨두면
  //   리뷰웹시스템[3버전]에서 모달이 스타일 없이 뜬다). 1회만 주입한다.
  // ★ 모달 '껍데기' CSS(.modal-overlay/.modal-box/.rform-* 등)는 원래 admin.html 이
  //   링크하는 css/index.css 에만 있었다 — 리뷰웹시스템[3버전]은 그 테마를 안 쓰므로 모달이
  //   오버레이가 아니라 **페이지 하단에 일반 블록으로 흘렀다**(실측).
  //   → 필요한 규칙만 `#recruitModal` 로 **스코프해서** 모듈에 동봉한다.
  //     · 스코프 = 호스트 페이지의 다른 모달·폼을 건드리지 않는다
  //     · CSS 변수는 폴백 값을 넣어 admin 테마 변수가 없는 화면에서도 제대로 보인다
  var SHELL_CSS = `body.rf-recruit-modal-open{overflow:hidden}
#recruitModal.modal-overlay{position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:20px;z-index:5000;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);animation:fadeIn .2s ease}
#recruitModal .modal-box{background:var(--card,#FFFFFF);border-radius:14px;width:100%;max-width:460px;max-height:calc(100vh - 40px);box-shadow:0 8px 48px rgba(15,23,42,.18),0 2px 12px rgba(15,23,42,.10);overflow:hidden;display:flex;flex-direction:column;animation:slideUp .22s ease}
#recruitModal .modal-header{display:flex;align-items:center;justify-content:space-between;padding:16px 22px;border-bottom:1px solid var(--border,#E2E8F0);background:#f8faff}
#recruitModal .modal-header h3{font-size:1rem;font-weight:600}
#recruitModal .modal-header .btn-icon-sm{background:rgba(15,23,42,.06);color:var(--t2,#475569);border:1px solid var(--border,#E2E8F0)}
#recruitModal .modal-header .btn-icon-sm:hover{background:rgba(15,23,42,.12);color:var(--t1,#0F172A)}
#recruitModal .modal-body{padding:20px;overflow-y:auto;flex:1;min-height:0}
#recruitModal .rform-input{padding:8px 11px;border:1.5px solid var(--border,#E2E8F0);border-radius:8px;font-size:.82rem;color:var(--t1,#0F172A);outline:none;transition:border-color .15s;font-family:inherit;width:100%;box-sizing:border-box}
#recruitModal .rform-input:focus{border-color:var(--p,#007aff)}
#recruitModal textarea.rform-input{line-height:1.5}
#recruitModal .rform-label{font-size:.78rem;font-weight:600;color:var(--t2,#475569)}
#recruitModal .rform-group{display:flex;flex-direction:column;gap:5px}
#recruitModal .rform-req{color:var(--err,#c9302c)}
#recruitModal .rchan-btn{padding:5px 13px;border:1.5px solid var(--border,#E2E8F0);border-radius:14px;background:#fff;font-size:.75rem;font-weight:600;color:var(--t2,#475569);cursor:pointer;transition:all .12s;transition-property:background-color,border-color,color,box-shadow,opacity,transform}
#recruitModal .rchan-btn:hover{border-color:var(--p,#007aff);color:var(--p,#007aff)}
#recruitModal .rchan-btn.active{background:var(--p,#007aff);border-color:var(--p,#007aff);color:#fff}
#recruitModal .rbadge-preset{ display:inline-flex;align-items:center;gap:4px; padding:3px 10px;border-radius:14px; border:1.5px dashed #a6c8fb; background:#f5f9ff;color:#0066cc; font-size:.72rem;font-weight:600; cursor:pointer;transition:all .15s;transition-property:background-color,border-color,color,box-shadow,opacity,transform; white-space:nowrap; }
#recruitModal .rbadge-preset::before{content:"+";font-weight:600;opacity:.7}
#recruitModal .rbadge-preset:hover{background:#e8f1fe;border-color:#007aff;border-style:solid;transform:translateY(-1px)}
#recruitModal .rbadge-preset:active{transform:translateY(0);background:#cce0fb}
#recruitModal .admin-header .btn-icon-sm{color:rgba(255,255,255,.8)}
#recruitModal .btn-icon-sm{width:34px;height:34px;background:rgba(255,255,255,.18);border:none;border-radius:50%;color:#fff;font-size:.9rem;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:var(--tr,all .15s);flex-shrink:0}
#recruitModal .btn-icon-sm:hover{background:rgba(255,255,255,.3)}
#recruitModal.hidden{display:none!important}
/* 폰트어썸이 없는 화면에서도 아이콘 자리가 레이아웃을 밀지 않게 */
#recruitModal .fas:not([class*="fa-"]){display:none}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
@keyframes slideUp{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}
/* ── [저장] 버튼 인터랙션 ────────────────────────────────────────
   ★ 인라인 style 을 클래스로 옮겼다 — 인라인은 :hover/:active 의 background 를
     이길 수 없어(특이성 아님, 인라인 우선) "눌렸는지 모르겠다"가 고쳐지지 않는다. */
#recruitModal .rf-savebtn{padding:8px 18px;background:var(--p,#007aff);color:#fff;border:none;border-radius:8px;
  font-size:.82rem;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:5px;font-family:inherit;
  box-shadow:0 1px 2px rgba(0,0,0,.14);transition:background .13s,box-shadow .13s,transform .13s}
#recruitModal .rf-savebtn:hover:not(:disabled){background:#0066cc;box-shadow:0 1px 2px rgba(0,0,0,.06);transform:translateY(-1px)}
#recruitModal .rf-savebtn:active:not(:disabled){background:#0066cc;box-shadow:0 1px 2px rgba(0,0,0,.12);transform:translateY(0)}
#recruitModal .rf-savebtn:focus-visible{outline:3px solid rgba(0,122,255,.35);outline-offset:2px}
#recruitModal .rf-savebtn:disabled{cursor:default;transform:none;box-shadow:none}
#recruitModal .rf-savebtn.busy{background:#80bdff}
#recruitModal .rf-savebtn.done{background:#16A34A}
#recruitModal .rf-spin{width:12px;height:12px;border:2px solid rgba(255,255,255,.45);border-top-color:#fff;border-radius:50%;
  display:inline-block;animation:rfSpin .7s linear infinite}
@keyframes rfSpin{to{transform:rotate(360deg)}}
/* ── 저장 차단·실패 안내 = 모달 **안쪽** ────────────────────────
   ★ 토스트로 내보내면 안 된다 — 리뷰웹시스템[3버전]의 토스트는 z-index 60 이고
     이 모달은 5000 + backdrop-filter 라 **덮개 아래에 깔려 보이지 않는다**(실측).
     그래서 모달이 떠 있는 동안의 안내는 전부 여기서 그린다. */
#recruitModal .rf-quota-lock{display:flex;flex-direction:column;gap:2px;margin-top:6px;padding:8px 10px;
  border:1px solid #FDE68A;border-radius:8px;background:#FFFBEB;color:#92400E;font-size:11px;line-height:1.5}
#recruitModal .rf-quota-lock b{font-weight:700}
#recruitModal .rf-opt-row input.rf-locked{background:#F1F5F9;color:#64748B;cursor:not-allowed}

#recruitModal .modal-footer{position:relative}
#recruitModal .rf-blockbar{position:absolute;left:18px;right:18px;bottom:calc(100% + 6px);background:#FDF0F0;
  border:1.5px solid #F4C3C3;border-radius:9px;padding:8px 11px;font-size:.74rem;
  font-weight:600;color:#B42318;display:flex;align-items:center;gap:7px;box-shadow:0 1px 2px rgba(0,0,0,.06);
  z-index:2;animation:fadeIn .16s ease}
#recruitModal .rf-blockbar .rf-bb-go{margin-left:auto;flex:none;font-size:.7rem;font-weight:700;color:#B42318;background:#fff;
  border:1px solid #F4C3C3;border-radius:6px;padding:3px 8px;cursor:pointer;font-family:inherit}
#recruitModal .modal-footer.rf-shake{animation:rfShake .38s ease}
@keyframes rfShake{0%,100%{transform:translateX(0)}20%{transform:translateX(-6px)}40%{transform:translateX(5px)}
  60%{transform:translateX(-3px)}80%{transform:translateX(2px)}}
#recruitModal .rf-chk-blink{animation:rfBlink 1.1s ease 2}
@keyframes rfBlink{0%,100%{box-shadow:0 0 0 0 rgba(229,72,77,0)}45%{box-shadow:0 0 0 4px rgba(229,72,77,.28)}}
@media (prefers-reduced-motion: reduce){
  #recruitModal .rf-savebtn:hover:not(:disabled){transform:none}
  #recruitModal .modal-footer.rf-shake{animation:none}
  #recruitModal .rf-chk-blink{animation:none}
}`;

  /* 폰트어썸이 없는 호스트(리뷰웹시스템[3버전])에서는 아이콘이 **빈 자리**로 뜬다 —
     닫기(×)가 보이지 않으면 모달을 못 닫는다. CSS만으로는 폰트 유무를 알 수 없어
     마운트 시 1회 탐지해 글리프 폴백을 넣는다(폰트어썸이 있으면 아무 것도 안 한다). */
  var ICON_FALLBACK = {
    'fa-times': '\\2715', 'fa-bullhorn': '\\1F4E2', 'fa-link': '\\1F517',
    'fa-cloud-download-alt': '\\2B07', 'fa-image': '\\1F5BC', 'fa-eye': '\\1F441',
    'fa-mobile-alt': '\\1F4F1', 'fa-plus': '\\FF0B', 'fa-save': '\\1F4BE',
  };
  function injectIconFallback() {
    if (document.getElementById('recruit-modal-iconfb')) return;
    var probe = document.createElement('i');
    probe.className = 'fas fa-times';
    probe.style.cssText = 'position:absolute;left:-9999px';
    document.body.appendChild(probe);
    var fam = (getComputedStyle(probe).fontFamily || '');
    document.body.removeChild(probe);
    if (/font\s*awesome/i.test(fam)) return;          // 폰트어썸 있음 — 폴백 불필요
    var rules = Object.keys(ICON_FALLBACK).map(function (k) {
      return '#recruitModal .' + k + '::before{content:"' + ICON_FALLBACK[k] + '"}';
    });
    var st = document.createElement('style');
    st.id = 'recruit-modal-iconfb';
    st.textContent = '#recruitModal .fas{font-style:normal;line-height:1}\n' + rules.join('\n');
    document.head.appendChild(st);
  }

  /* ═══ v2 레이아웃 CSS — 레일(배치 편집) / 카드 한 벌 / 미리보기 ═══
     ★ 이 블록은 @media 밖 최상위에 있어야 한다 — 안에 넣으면 특정 폭에서만 적용된다(실측 버그).
     ★ 변수는 전부 폴백을 단다 — admin 테마(css/index.css)가 없는 화면(리뷰웹시스템[3버전])에서
       var(--border) 가 무효값이 되면 테두리·색이 통째로 날아간다.
     ★ 선택자는 #recruitModal 또는 .rf-* 만 — 호스트 화면 오염 금지(회귀가드가 토큰을 센다). */
  var CSS = `.rf-split{display:flex;flex:1;min-height:0;overflow:hidden}
.rf-main{flex:1;min-width:0;display:flex;flex-direction:column;min-height:0}
.rf-side{width:340px;flex-shrink:0;border-left:1px solid var(--border,#E2E8F0);background:#F7F9FC;
         display:flex;flex-direction:column;min-height:0}
/* ── 레일(목차 = 배치 편집기) ── */
.rf-rail{width:176px;flex-shrink:0;border-right:1px solid var(--border,#E2E8F0);background:#FAFCFF;
         display:flex;flex-direction:column;min-height:0;overflow-y:auto;padding:10px 8px}
.rf-rail-t{font-size:.6875rem;font-weight:700;color:var(--t3,#6a6a6f);letter-spacing:.08em;padding:2px 8px 8px}
.rf-ritem{display:flex;gap:6px;align-items:center;padding:8px 8px;border-radius:9px;font-size:.72rem;font-weight:600;
          color:var(--t2,#475569);margin-bottom:2px;cursor:pointer;border:1.5px solid transparent;user-select:none}
.rf-ritem:hover{background:#F1F5FB}
.rf-ritem.on{background:#EEF4FE;color:#0066cc;border-color:#CFE0FB}
.rf-ritem.rf-lift{opacity:.45;outline:2px dashed var(--p,#007aff);outline-offset:1px}
.rf-rhnd{cursor:grab;color:#6a6a6f;font-weight:700;letter-spacing:0;flex-shrink:0}
.rf-rhnd:active{cursor:grabbing}
.rf-rno{width:17px;height:17px;border-radius:50%;background:#E7EDF6;color:#6a6a6f;font-size:.6875rem;font-weight:700;
        display:flex;align-items:center;justify-content:center;flex-shrink:0}
.rf-ritem.on .rf-rno{background:var(--p,#007aff);color:#fff}
.rf-rno-pin{background:transparent;font-size:.6875rem}
.rf-rlb{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rf-rmk{font-size:.6875rem;font-weight:700;flex-shrink:0}
.rf-rmk.req{color:#DC2626}
.rf-rmk.okk{color:#1a7f37}
.rf-rmk.wrn{color:#B45309}
.rf-rpin,.rf-rpinb{opacity:.82}
.rf-rtip{font-size:.6875rem;color:#6a6a6f;font-weight:600;line-height:1.6;padding:8px 8px 6px;margin-top:auto}
.rf-rpre{display:flex;flex-direction:column;gap:4px;padding:0 6px 4px}
.rf-rpbtn{padding:6px 8px;border:1.5px solid var(--border,#E2E8F0);border-radius:8px;background:#fff;font-size:.6875rem;
          font-weight:600;color:var(--t2,#475569);cursor:pointer;font-family:inherit;text-align:center}
.rf-rpbtn:hover{border-color:var(--p,#007aff);color:var(--p,#007aff)}
/* ── 카드 한 벌(색 박스 폐기 — 모든 묶음이 같은 문법) ── */
.rf-card{border:1px solid var(--border,#E2E8F0);border-radius:12px;background:var(--card,#fff);overflow:hidden;flex-shrink:0}
.rf-ch{display:flex;align-items:center;gap:8px;padding:8px 13px;background:#F8FAFD;border-bottom:1px solid var(--border,#E2E8F0)}
.rf-ct{font-size:.78rem;font-weight:700;color:var(--t1,#0F172A);white-space:nowrap}
.rf-cn{flex:1;font-size:.6875rem;font-weight:600;color:var(--t3,#6a6a6f);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rf-cb{padding:11px 13px;display:flex;flex-direction:column;gap:2px}
.rf-pinbadge{font-size:.6875rem;font-weight:700;color:#6a6a6f;border:1px dashed var(--border,#E2E8F0);border-radius:6px;padding:1px 6px;flex-shrink:0}
.rf-legacy{border-color:#F4C978;background:#FFFDF6}
/* 밀도 — 라벨·입력 간격을 좁혀 한 화면에 더 담는다 */
.rf-main .rform-label{margin-bottom:2px;font-size:.72rem}
.rf-main .rform-input{padding:7px 9px;font-size:.82rem}
.rf-main textarea.rform-input{min-height:52px}
.rf-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;align-items:start;margin-bottom:8px}
@media (max-width:1100px){ .rf-grid2{grid-template-columns:1fr} }
/* 가로 표기 — 라벨 82px 우측정렬 **한 종**(v2 통일 — 종전 64/76px 혼재가 들쭉날쭉의 원인) */
.rf-hrow{display:grid;grid-template-columns:82px 1fr;gap:8px;align-items:center;margin-bottom:8px}
.rf-hrow.rf-hrow-top{align-items:start}
.rf-hrow.rf-hrow-top .rf-hl{padding-top:7px}
.rf-hrow .rf-hl{font-size:.72rem;font-weight:600;color:var(--t2,#475569);text-align:right;line-height:1.25}
.rf-hrow .rform-input{margin:0}
.rf-time-control{display:flex;align-items:center;gap:6px;min-width:0}
.rf-time-range{position:relative;display:grid;grid-template-columns:minmax(0,1fr) 18px minmax(0,1fr);flex:1;min-width:180px}
.rf-time-field{height:30px;min-width:0;padding:0 8px;border:1px solid var(--border,#E2E8F0);background:var(--card,#fff);color:var(--t1,#0F172A);font:inherit;font-size:.76rem;text-align:left;cursor:pointer;transition:border-color .16s ease-out,background-color .16s ease-out}
.rf-time-field:first-child{border-radius:7px 0 0 7px}.rf-time-field:last-of-type{border-left:0;border-radius:0 7px 7px 0}.rf-time-field:hover{border-color:var(--p,#007aff)}.rf-time-field:disabled{cursor:not-allowed;background:#F3F6FA;color:#94A3B8}
.rf-time-divider{display:grid;place-items:center;border-top:1px solid var(--border,#E2E8F0);border-bottom:1px solid var(--border,#E2E8F0);background:var(--card,#fff);color:var(--t3,#6a6a6f);font-size:.72rem}.rf-time-range.is-disabled{opacity:.64}
.rf-time-picker{position:absolute;z-index:30;top:calc(100% + 6px);left:0;width:258px;padding:8px;border:1px solid var(--border,#E2E8F0);border-radius:9px;background:var(--card,#fff);box-shadow:0 14px 28px rgb(0 0 0 / .12)}
.rf-time-picker-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:7px;color:var(--t2,#475569);font-size:.6875rem}.rf-time-picker-head button{display:grid;place-items:center;width:20px;height:20px;border:0;border-radius:5px;background:transparent;color:var(--t3,#6a6a6f);font:inherit;cursor:pointer}.rf-time-picker-head button:hover{background:#F1F5F9;color:var(--t2,#475569)}
.rf-time-picker-body{display:grid;grid-template-columns:1fr 74px;gap:8px}.rf-time-picker-body>div>span{display:block;margin-bottom:4px;color:var(--t3,#6a6a6f);font-size:.6875rem;font-weight:700}.rf-time-hour-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:3px}.rf-time-minute-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:3px}.rf-time-hour-grid button,.rf-time-minute-grid button{height:24px;padding:0;border:0;border-radius:4px;background:#F5F7FA;color:var(--t2,#475569);font:inherit;font-size:.6875rem;font-weight:700;cursor:pointer}.rf-time-hour-grid button:hover,.rf-time-minute-grid button:hover{background:#E7F0FF;color:var(--p,#007aff)}.rf-time-hour-grid button.on,.rf-time-minute-grid button.on{background:var(--p,#007aff);color:#fff}
@media (prefers-reduced-motion:reduce){.rf-time-field{transition:none}}
@media (max-width:1100px){
  .rf-hrow,.rf-hrow.rf-hrow-top{grid-template-columns:1fr;gap:3px}
  .rf-hrow .rf-hl{text-align:left;padding-top:0}
}
/* 진행상품 표 — 상품명 · 옵션명 · 결제금액 · 총인원 · 일건수
   ★ 2모드(2026-08-07): [옵션 없는 작업]은 옵션명 칸 자체가 없고, [옵션 있는 작업]은
     상품 그룹 머리(상품명 · 총인원 자동합계) 아래에 옵션 행이 들여쓰기로 붙는다.
     행 DOM(.rf-opt-row + .rf-opt-prod/.rf-opt-name/…)은 **두 모드 공통**이라
     저장 계약(readOptRows/_readProdRows)이 갈라지지 않는다 — 보이는 칸만 CSS로 바뀐다. */
.rf-prod-head,.rf-opt-row{display:grid;grid-template-columns:1.6fr 1fr .85fr .62fr .62fr 26px;gap:6px;align-items:center}
.rf-prod-head{font-size:.6875rem;font-weight:700;color:var(--t3,#6a6a6f);padding:0 2px 4px;border-bottom:1px solid var(--border,#E2E8F0);margin-bottom:5px}
.rf-opt-row{margin-bottom:6px}
.rf-opt-row .rform-input{font-size:.74rem;padding:6px 7px;margin:0}
.rf-opt-row .rf-opt-pay,.rf-opt-row .rf-opt-rt,.rf-opt-row .rf-opt-dl{text-align:right}
.rf-opt-row .rf-opt-prod.rf-dup{background:#FAFBFD;color:var(--t2,#475569)}
/* 작업 종류 스위치 */
#recruitModal .rf-pmsw{display:flex;align-items:center;gap:0;margin-bottom:9px;flex-wrap:wrap}
#recruitModal .rf-pm-btn{border:1px solid var(--border,#E2E8F0);background:var(--card,#fff);color:var(--t2,#475569);
  font-size:.73rem;font-weight:700;padding:6px 13px;cursor:pointer;margin:0}
#recruitModal .rf-pm-btn:first-of-type{border-radius:9px 0 0 9px}
#recruitModal .rf-pm-btn:nth-of-type(2){border-radius:0 9px 9px 0;border-left:0}
#recruitModal .rf-pm-btn.on{background:var(--p,#007aff);border-color:var(--p,#007aff);color:#fff}
#recruitModal .rf-pm-note{font-size:.6875rem;color:var(--t3,#6a6a6f);font-weight:600;margin-left:9px}
/* 모드별 열 구성 — 숨긴 칸은 값이 남아 있어도 _readProdRows/readOptRows 가 모드를 보고 무시한다 */
#recruitModal .rf-pm-none .rf-prod-head[data-pm="opt"],#recruitModal .rf-pm-opt .rf-prod-head[data-pm="none"],
#recruitModal .rf-pm-none .rf-pm-help[data-pm="opt"],#recruitModal .rf-pm-opt .rf-pm-help[data-pm="none"]{display:none}
#recruitModal .rf-pm-none .rf-prod-head[data-pm="none"],#recruitModal .rf-pm-none .rf-opt-row{grid-template-columns:1.6fr .85fr .62fr .62fr 26px}
#recruitModal .rf-pm-none .rf-opt-url{display:none}
#recruitModal .rf-pm-none .rf-opt-name{display:none}
#recruitModal .rf-pm-opt .rf-prod-head[data-pm="opt"],#recruitModal .rf-pm-opt .rf-opt-row{grid-template-columns:18px minmax(0,1.18fr) minmax(0,1fr) .85fr .62fr .62fr 26px}
#recruitModal .rf-pm-opt .rf-opt-prod{display:none}
#recruitModal .rf-pm-opt .rf-prod-head[data-pm="opt"]::before{content:''}
#recruitModal .rf-pm-opt .rf-prod-head[data-pm="opt"] span:first-child::before{content:'옵션 URL'}
#recruitModal .rf-pm-opt .rf-opt-row::before{content:'└';color:var(--t4,#CBD5E1);font-size:.72rem;text-align:center}
/* 상품 그룹 머리(옵션 있는 작업 전용) */
#recruitModal .rf-gp{border:1px solid var(--border,#E2E8F0);border-radius:10px;padding:9px 10px;margin-bottom:9px;background:#FCFDFF}
#recruitModal .rf-gp-head{display:grid;grid-template-columns:1fr .62fr 26px;gap:6px;align-items:center;margin-bottom:7px}
#recruitModal .rf-gp-head .rform-input{font-size:.76rem;font-weight:600;padding:6px 7px;margin:0}
#recruitModal .rf-gp-total{font-size:.72rem;font-weight:700;text-align:right;color:var(--t2,#475569)}
#recruitModal .rf-gp-add{border:1px dashed var(--border,#CBD5E1);background:transparent;color:var(--t2,#475569);
  border-radius:8px;font-size:.7rem;font-weight:700;padding:5px 10px;cursor:pointer;margin-top:2px}
/* 기간별 리뷰비(082) — 시작일 · 금액 · 메모 (종료일은 받지 않는다: 빈틈·겹침 원천 차단)
   v2: 녹색 강조 박스 → 카드 안의 점선 서브블록(통일 문법 — 켜고 끄는 것은 체크 하나) */
#recruitModal .rf-fee-box{border:1.5px dashed var(--border,#E2E8F0);border-radius:10px;padding:9px 11px;background:#FAFCFF;margin-top:4px}
#recruitModal .rf-fee-sw{display:flex;align-items:center;gap:9px;font-weight:700;font-size:.78rem;cursor:pointer}
#recruitModal .rf-fee-sw input{width:16px;height:16px;accent-color:var(--p,#007aff)}
#recruitModal .rf-fee-head,#recruitModal .rf-fee-row{display:grid;grid-template-columns:1.05fr .8fr 1.35fr 24px;gap:6px;align-items:center}
#recruitModal .rf-fee-head{font-size:.6875rem;font-weight:700;color:var(--t3,#6a6a6f);padding:0 2px 4px;
  border-bottom:1px solid var(--border,#E2E8F0);margin-bottom:6px}
#recruitModal .rf-fee-row{margin-bottom:6px}
#recruitModal .rf-fee-row .rform-input{font-size:.74rem;padding:6px 7px;margin:0}
#recruitModal .rf-fee-row .rf-fee-amt{text-align:right}
#recruitModal .rf-fee-row.rf-fee-now{background:#ECFDF5;border-radius:8px;padding:3px;margin:0 -3px 6px}
#recruitModal .rf-fee-del{border:none;background:none;color:#CBD5E1;font-size:.95rem;font-weight:700;cursor:pointer}
#recruitModal .rf-fee-del:hover{color:#c9302c}
#recruitModal .rf-fee-chk{font-size:.7rem;font-weight:600;display:flex;gap:6px;align-items:flex-start;margin-top:4px}
#recruitModal .rf-fee-chk.ok{color:#1a7f37}
#recruitModal .rf-fee-chk.warn{color:#B45309}
#recruitModal .rf-fee-chk.err{color:#DC2626}
/* 좁은 화면: 레일을 접고 세로로 되돌린다(입력이 우선 — 배치 편집은 넓은 화면 전용) */
@media (max-width:900px){
  .rf-split{flex-direction:column;overflow-y:auto}
  .rf-rail{display:none}
  .rf-side{width:auto;border-left:none;border-top:2px dashed var(--border,#E2E8F0)}
  .rf-side.collapsed{display:none}
  .rf-pvtoggle{display:block}
}
.rf-pvtoggle{display:none;width:100%;margin:0;padding:9px;background:#EEF3FD;color:var(--p,#007aff);
             border:none;border-top:1px solid var(--border,#E2E8F0);font-size:.76rem;font-weight:700;cursor:pointer;font-family:inherit}
/* 🔗 연결 탭 안내 + 유사도 추천 — 탭이 비어 있을 때만 뜬다(선택되면 사라진다) */
.rf-ltnote{margin:-2px 0 6px 90px;border:1px solid #F4C978;border-radius:9px;
  background:#FFFDF6;padding:8px 10px;font-size:.72rem;color:var(--t2,#475569);line-height:1.55}
.rf-ltnote.plain{border-color:var(--p,#007aff);background:#F6F9FF}
.rf-ltnote b{color:var(--t1,#0F172A)}
.rf-ltnote .rf-ltwant{font-weight:700;color:#92400E;word-break:break-all}
.rf-ltnote .rf-ltrow{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px}
.rf-ltnote .rf-ltcap{font-weight:700;color:var(--t2,#475569)}
.rf-ltsug{font-size:.71rem;font-weight:600;border:1px solid var(--border,#E2E8F0);background:#fff;color:var(--t1,#0F172A);
  border-radius:6px;padding:4px 10px;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:6px;
  max-width:100%;transition:border-color .12s,background .12s}
.rf-ltsug:hover{border-color:var(--p,#007aff);background:#F1F6FF}
.rf-ltsug .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:230px}
.rf-ltsug .pc{font-size:.6875rem;font-weight:700;color:var(--p,#007aff);background:#EFF4FF;border-radius:6px;padding:1px 6px;flex:none}
.rf-ltsug .sh{font-size:.6875rem;color:var(--t3,#6a6a6f);flex:none}
.rf-ltnote .rf-ltwo{font-size:.6875rem;font-weight:700;color:#92400E;background:#FEF3C7;border:1px solid #F59E0B;
  border-radius:7px;padding:3px 9px;cursor:pointer;font-family:inherit}
/* 🧹 4칸 정리 도우미(개선 ③·④) — 감지 경고 + 전/후 미리보기(적용은 사람이) */
.rf-clean-warn{font-size:.7rem;font-weight:600;color:#B45309;display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin-top:5px}
.rf-clean-warn .rchan-btn{font-size:.6875rem;padding:3px 10px;background:#FEF3C7;border-color:#F59E0B;color:#92400E}
.rf-clean-pv{border:1.5px dashed #F0B45E;border-radius:9px;background:#FFFDF6;padding:8px 10px;margin-top:6px;font-size:.7rem;color:var(--t2,#475569)}
.rf-clean-pv .rf-cpv-t{font-weight:700;color:#92400E;margin-bottom:4px}
.rf-clean-pv pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;margin:4px 0;line-height:1.65}
.rf-clean-pv .cut{background:#FEE2E2;text-decoration:line-through;border-radius:3px;padding:0 2px}
.rf-clean-pv .keep{background:#DCFCE7;border-radius:3px;padding:0 2px}
.rf-clean-pv .rf-cpv-btns{display:flex;gap:6px;justify-content:flex-end;margin-top:6px}
/* 🖼 작업내용 첨부 이미지 — 입력창 오른쪽, 같은 높이 썸네일(시안 A · docs/design-workdetail-images.html)
   ★ 세 칸(유입가이드·리뷰가이드·특이사항)이 같은 마크업·같은 위젯을 쓴다(사본 금지). */
/* ★ box-sizing 을 호스트 리셋에 기대지 않는다 — content-box 인 화면에서는 스트립이 padding·border
   만큼 더 높아져 입력창과 높이가 어긋난다(테마 없는 호스트에서 실측). */
#recruitModal .ig-wrap,#recruitModal .ig-wrap *{box-sizing:border-box}
#recruitModal .ig-wrap{display:flex;gap:8px;align-items:stretch}
#recruitModal .ig-wrap>textarea.rform-input{flex:1;min-width:0;height:82px;min-height:82px;resize:vertical}
#recruitModal .ig-strip{flex:none;width:326px;display:flex;gap:5px;align-items:stretch;height:82px;padding:4px;
  border:1px dashed var(--border,#E2E8F0);border-radius:9px;background:var(--bg2,#F8FAFC);overflow:hidden;
  transition:border-color .15s,background .15s}
#recruitModal .ig-strip.drag{border-style:solid;border-color:var(--p,#007aff);background:#EEF3FD}
#recruitModal .ig-strip.err{border-color:#FCA5A5;background:#FEF2F2}
#recruitModal .ig-file{display:none}
#recruitModal .ig-thumb{position:relative;flex:none;width:74px;height:100%;border-radius:7px;overflow:hidden;padding:0;
  border:1px solid var(--border,#E2E8F0);background:#EEF1F6;cursor:zoom-in}
#recruitModal .ig-thumb img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
#recruitModal .ig-thumb .ig-x{position:absolute;top:3px;right:3px;width:17px;height:17px;border:none;border-radius:50%;
  background:rgba(16,24,40,.62);color:#fff;font-size:.6875rem;line-height:1;cursor:pointer;display:grid;place-items:center;padding:0}
#recruitModal .ig-thumb .ig-x:hover{background:rgba(220,38,38,.92)}
#recruitModal .ig-thumb .ig-n{position:absolute;left:3px;bottom:3px;font-size:.6875rem;font-weight:700;color:#fff;
  background:rgba(16,24,40,.55);border-radius:4px;padding:1px 4px;line-height:1.35}
#recruitModal .ig-thumb .ig-g{position:absolute;left:0;top:0;bottom:0;width:13px;cursor:grab;display:grid;place-items:center;
  background:linear-gradient(90deg,rgba(16,24,40,.5),rgba(16,24,40,0));color:#fff;font-size:.6875rem;line-height:1}
#recruitModal .ig-thumb.dragging{opacity:.4}
#recruitModal .ig-thumb.dropL{box-shadow:inset 3px 0 0 var(--p,#007aff)}
#recruitModal .ig-thumb.dropR{box-shadow:inset -3px 0 0 var(--p,#007aff)}
#recruitModal .ig-thumb.up img{opacity:.35;filter:grayscale(.4)}
#recruitModal .ig-thumb.up::after{content:"올리는 중";position:absolute;inset:0;display:grid;place-items:center;
  font-size:.6875rem;font-weight:700;color:var(--p,#007aff)}
#recruitModal .ig-thumb.bad{border-color:#FCA5A5}
#recruitModal .ig-thumb.bad img{opacity:.3}
#recruitModal .ig-thumb.bad::after{content:"실패";position:absolute;inset:0;display:grid;place-items:center;
  font-size:.6875rem;font-weight:700;color:#DC2626}
#recruitModal .ig-add{flex:none;width:74px;height:100%;padding:0;border:1px dashed var(--border,#E2E8F0);border-radius:7px;
  background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;cursor:pointer;
  font-size:.6875rem;font-weight:600;color:var(--t3,#6a6a6f);font-family:inherit}
#recruitModal .ig-add:hover{border-color:var(--p,#007aff);color:var(--p,#007aff);background:#F5F9FF}
#recruitModal .ig-add .plus{font-size:.95rem;line-height:1;font-weight:400}
#recruitModal .ig-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;
  cursor:pointer;border-radius:7px;text-align:center;padding:0 8px;border:none;background:transparent;font-family:inherit}
#recruitModal .ig-empty:hover{background:#F5F9FF}
#recruitModal .ig-empty .t1{font-size:.6875rem;font-weight:700;color:var(--t3,#6a6a6f)}
#recruitModal .ig-empty .t2{font-size:.6875rem;color:var(--t4,#6a6a6f)}
#recruitModal .ig-empty:hover .t1{color:var(--p,#007aff)}
#recruitModal .ig-msg{font-size:.6875rem;font-weight:600;margin-top:3px;color:var(--t3,#6a6a6f)}
#recruitModal .ig-msg.warn{color:#B45309}
#recruitModal .ig-msg.bad{color:#DC2626}
#recruitModal .ig-msg.ok{color:#15803D}
/* ★ 결정 459 — 관리자 창 영수증 사진 칸(기존 사진 칸 클래스 그대로 · 줄바꿈 격자 · 많으면 스크롤) */
#recruitModal .rcp-wrap{margin-top:10px;padding-top:10px;border-top:1px dashed #CBD5E1}
#recruitModal .rcp-wrap,#recruitModal .rcp-wrap *{box-sizing:border-box}
#recruitModal .rcp-h{font-size:.82rem;color:#0F766E;margin-bottom:6px}
#recruitModal .rcp-sub{font-size:.72rem;font-weight:600;color:var(--t3,#64748B);margin-left:4px}
#recruitModal .rcp-note{font-size:.72rem;color:#64748B;background:#fff;border:1px solid #E2E8F0;border-radius:7px;padding:6px 9px;margin-bottom:6px;line-height:1.5}
#recruitModal .rcp-note.bad{color:#B42318;border-color:#FCA5A5;background:#FEF2F2}
#recruitModal .rcp-grid{display:flex;flex-wrap:wrap;gap:5px;max-height:260px;overflow-y:auto;padding:4px;border:1px dashed var(--border,#E2E8F0);border-radius:9px;background:var(--bg2,#F8FAFC)}
#recruitModal .rcp-grid .ig-thumb,#recruitModal .rcp-grid .ig-add{height:74px;cursor:zoom-in}
#recruitModal .rcp-grid .ig-add{cursor:pointer}
#recruitModal .rcp-grid .ig-x{cursor:pointer}
#recruitModal .rcp-chip{position:absolute;left:3px;top:3px;max-width:calc(100% - 26px);font-size:.6875rem;font-weight:700;line-height:1.3;padding:1px 4px;border-radius:4px;background:#92400E;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#recruitModal .rcp-taken .rcp-chip{max-width:calc(100% - 6px);font-size:.6875rem}
#recruitModal .rcp-chip-rm{background:#B42318}
#recruitModal .rcp-chip-new{background:#0F766E}
#recruitModal .rcp-chip-unk{top:auto;bottom:3px;background:#B45309}
/* ★ 결정 501 자동 세우기 — 서버가 눕거나 거꾸로 찍힌 영수증을 세워서 올렸다는 작은 표시(안내색 = 새 사진 칩과 같은 초록 계열 · 칸 폭 안에서 잘리지 않게 글자를 조금 줄임) */
#recruitModal .rcp-chip-rot{top:auto;bottom:3px;left:2px;max-width:calc(100% - 4px);font-size:.6875rem;padding:1px 3px;background:#047857}
/* ★ 결정 501 — 글자 인식이 어려워 서버가 올리지 않은 사진: 썸네일 + 이유(기존 빨간 안내 .rcp-note.bad 와 같은 색) */
#recruitModal .rcp-rejects{display:flex;flex-direction:column;gap:4px;margin-top:6px}
#recruitModal .rcp-rej-h{font-size:.7rem;font-weight:700;color:#B42318}
#recruitModal .rcp-rej{display:flex;align-items:center;gap:8px;padding:5px 8px;border:1px solid #FCA5A5;background:#FEF2F2;border-radius:7px;min-width:0}
#recruitModal .rcp-rej img{flex:none;width:40px;height:40px;object-fit:cover;border-radius:5px;border:1px solid #FCA5A5}
#recruitModal .rcp-rej-t{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;font-size:.7rem;line-height:1.45;color:#B42318;overflow-wrap:anywhere}
#recruitModal .rcp-rej-t i{font-style:normal;font-size:.6875rem;color:#64748B}
#recruitModal .rcp-rej-x{flex:none;width:22px;height:22px;border:none;border-radius:50%;background:rgba(15,23,42,.55);color:#fff;font-size:.7rem;line-height:1;cursor:pointer;font-family:inherit}
#recruitModal .rcp-rej-x:hover{background:rgba(220,38,38,.92)}
#recruitModal .ig-thumb.rcp-rm img{opacity:.3;filter:grayscale(.6)}
#recruitModal .ig-thumb.rcp-rm{border-color:#FCA5A5}
#recruitModal .ig-thumb.rcp-new{border-color:#5EEAD4}
#recruitModal .rcp-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px}
#recruitModal .rcp-apply{border:none;border-radius:8px;background:#0F766E;color:#fff;font-size:.78rem;font-weight:700;padding:8px 14px;cursor:pointer;font-family:inherit}
#recruitModal .rcp-apply:disabled{background:#CBD5E1;color:#fff;cursor:not-allowed}
#recruitModal .rcp-help{font-size:.6875rem;color:#64748B;line-height:1.45;flex:1;min-width:180px}
/* 좁은 화면: 스트립이 입력창 아래로(렌더러는 한 벌 — CSS만 바뀐다) */
@media (max-width:1100px){
  #recruitModal .ig-wrap{flex-direction:column}
  #recruitModal .ig-strip{width:100%}
}
/* 🔍 확대 팝업 — body 직속(모달 스크롤 컨테이너 밖).
   ★★ z-index 는 **이 모달(#recruitModal.modal-overlay = 5000)보다 위**여야 한다.
      종전 3000 은 "모달은 2000"이라는 잘못된 전제로 정한 값이라 확대 화면이 **모달 뒤에서
      열려** 수정 중에는 사진을 크게 볼 수 없었다(실측 신고). 저장 안내(#campSaveFb 6000)
      보다는 아래 — 그 카드는 모달이 닫힌 뒤에 뜬다. */
#igLightbox{position:fixed;inset:0;z-index:5500;background:rgba(8,12,20,.84);display:none;
  align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:34px}
#igLightbox.on{display:flex}
#igLightbox:focus{outline:none}
/* ★ 닫기(✕)는 **이미지 모서리**에 붙인다(화면 모서리 아님) — 그러려면 이미지를 감싼
   래퍼가 이미지 크기 그대로여야 한다: inline-block + line-height:0(이미지 아래 여백 제거). */
#igLightbox .iglb-wrap{position:relative;display:inline-block;max-width:min(980px,86vw);line-height:0}
#igLightbox img{display:block;max-width:100%;max-height:70vh;border-radius:10px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.4)}
#igLightbox .iglb-bar{display:flex;align-items:center;gap:13px;color:#E8EDF6;font-size:.78rem;font-weight:600}
#igLightbox .iglb-btn{width:38px;height:38px;border-radius:50%;border:1px solid rgba(255,255,255,.28);
  background:rgba(255,255,255,.1);color:#fff;font-size:1.05rem;cursor:pointer;display:grid;place-items:center;padding:0;font-family:inherit}
#igLightbox .iglb-btn:disabled{opacity:.26;cursor:default}
#igLightbox .iglb-btn:not(:disabled):hover{background:rgba(255,255,255,.24)}
/* 이미지 우측상단 — 모서리에 반쯤 걸치게(사진을 가리지 않으면서 어디에 붙은 버튼인지 분명) */
#igLightbox .iglb-close{position:absolute;top:-13px;right:-13px;width:34px;height:34px;border-radius:50%;
  border:1px solid rgba(255,255,255,.34);background:#1B2536;color:#fff;font-size:1rem;line-height:1;cursor:pointer;
  font-family:inherit;box-shadow:0 4px 14px rgba(0,0,0,.45);z-index:1;display:flex;align-items:center;justify-content:center}
#igLightbox .iglb-close:hover{background:#2A3750}
#igLightbox .iglb-close:focus-visible{outline:3px solid rgba(0,122,255,.6);outline-offset:2px}
#igLightbox .iglb-fld{font-size:.6875rem;font-weight:700;color:#80bdff;letter-spacing:.03em}
#igLightbox .iglb-tip{font-size:.6875rem;color:#7E8BA0}
/* ── 최종 런타임 편집기: 고밀도 행형 구조 ── */
#recruitModal .rf-box{translate:19px 0;height:calc(100vh - 78px)!important;min-height:630px;max-height:940px!important;border-radius:16px;box-shadow:0 18px 48px rgba(15,23,42,.18),0 3px 12px rgba(15,23,42,.08)}
#recruitModal .modal-header{padding:13px 16px;background:#F8FAFD}
#recruitModal .modal-header h3{font-size:.92rem;letter-spacing:0}
/* 🚀 작업 시작 설정 — 접수 직후 사람이 마무리해야 하는 칸만 짚어 주는 줄.
   ★ 막지 않는다(경고 전용) · 클릭하면 그 칸으로 데려간다 · 색은 리터럴(테마 없는 호스트). */
#recruitModal .rf-startcheck{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0;padding:0;border:0;background:transparent}
#recruitModal .rf-startcheck .scc{display:inline-flex;align-items:center;gap:5px;font-size:.7rem;font-weight:600;
  padding:4px 8px;border-radius:6px;border:1px solid #FECACA;background:#FFF7F7;color:#C2410C;cursor:pointer}
#recruitModal .rf-startcheck .scc:hover{border-color:#FB7185;background:#FFF1F2}
#recruitModal .rf-startcheck .scc.miss{border-color:#FCA5A5;background:#FFF7F7;color:#C2410C}
#recruitModal .rf-startcheck .scc b{font-weight:700}
#recruitModal .rf-rail{width:197px;padding:14px 10px;background:#FBFCFE;overflow:hidden}
#recruitModal .rf-rail-t{padding:2px 8px 12px;color:#172033;font-size:.82rem;letter-spacing:0}
#recruitModal .rf-rail-t span{display:block;margin-top:4px;color:#6a6a6f;font-size:.6875rem;font-weight:600;letter-spacing:0}
#recruitModal .rf-step-list{display:grid;gap:2px}
#recruitModal .rf-step{display:grid;grid-template-columns:20px minmax(0,1fr) auto;align-items:center;gap:7px;min-height:31px;width:100%;padding:5px 7px;border:1px solid transparent;border-radius:7px;background:transparent;color:#526078;font:inherit;font-size:.7rem;font-weight:700;text-align:left;cursor:pointer;transition:background-color .16s ease-out,border-color .16s ease-out,color .16s ease-out}
#recruitModal .rf-step:hover{background:#F1F5FA;color:#263449}
#recruitModal .rf-step.on{border-color:#C9D9F5;background:#EDF4FF;color:#0066cc}
#recruitModal .rf-step-no{display:grid;place-items:center;width:18px;height:18px;border:1px solid currentColor;border-radius:50%;font-size:.6875rem;font-style:normal}
#recruitModal .rf-step .rf-rmk{margin-left:auto}
#recruitModal .rf-side-audit{margin-top:auto;padding:10px 8px 0;border-top:1px solid #DCE3EC;color:#526078;font-size:.6875rem;line-height:1.45}
#recruitModal .rf-side-audit-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;font-size:.7rem;font-weight:700;color:#243148}
#recruitModal .rf-side-audit-head strong{color:#0066cc;font-size:.9rem}
#recruitModal .rf-side-audit-head strong.warn{color:#9a5b00}
#recruitModal .rf-side-audit #rf_part_check{display:grid;gap:4px}
#recruitModal .rf-side-audit #rf_part_check>*{font-size:.6875rem;line-height:1.3}
#recruitModal .rf-side{width:309px;background:#FBFCFE}
#recruitModal .modal-body{gap:0!important;padding:0 16px 18px!important}
#recruitModal .rf-card{border:0;border-bottom:1px solid #DCE3EC;border-radius:0;overflow:visible;background:transparent}
#recruitModal .rf-card:last-child{border-bottom:0}
#recruitModal .rf-ch{padding:15px 0 7px;border:0;background:transparent}
#recruitModal .rf-ct{font-size:.84rem;letter-spacing:0}
#recruitModal .rf-cn{display:none}
#recruitModal .rf-pinbadge{display:none}
#recruitModal .rf-cb{padding:0 0 14px;gap:0}
#recruitModal .rf-grid2{display:block;margin:0}
#recruitModal .rf-hrow{grid-template-columns:minmax(112px,25%) minmax(0,75%);gap:0;min-height:37px;margin:0;border:1px solid #DCE3EC;border-bottom:0;background:#FFFFFF}
#recruitModal .rf-hrow:first-child{border-radius:8px 8px 0 0}
#recruitModal .rf-hrow:last-child{border-bottom:1px solid #DCE3EC;border-radius:0 0 8px 8px}
#recruitModal .rf-hrow.rf-hrow-top{align-items:stretch;min-height:37px}
#recruitModal .rf-hrow.rf-hrow-top .rf-hl{padding-top:7px}
#recruitModal .rf-hrow .rf-hl{display:flex;align-items:center;padding:6px 10px;background:#FBFCFE;color:#46546B;font-size:.6875rem;font-weight:700;text-align:left;line-height:1.3}
#recruitModal .rf-hrow>:not(.rf-hl){min-width:0;padding:4px 7px}
#recruitModal .rf-hrow>.rform-input{height:30px;margin:auto 7px;padding:4px 7px}
#recruitModal .rf-main .rform-input{min-height:26px;height:26px;padding:4px 7px;border-color:#D5DEE9;border-radius:5px;font-size:.72rem;line-height:1.25}
#recruitModal .rf-main textarea.rform-input{min-height:56px;padding:7px}
#recruitModal .rchan-btn,#recruitModal .rf-pm-btn,#recruitModal .rf-status-buttons button{min-height:26px;padding:4px 8px;border:1px solid #D5DEE9;border-radius:5px;background:#FFFFFF;color:#5D6B80;font:inherit;font-size:.6875rem;font-weight:700;line-height:1;cursor:pointer;transition:background-color .16s cubic-bezier(.16,1,.3,1),border-color .16s cubic-bezier(.16,1,.3,1),color .16s cubic-bezier(.16,1,.3,1),transform .16s cubic-bezier(.16,1,.3,1)}
#recruitModal .rchan-btn:hover,#recruitModal .rf-pm-btn:hover,#recruitModal .rf-status-buttons button:hover{border-color:#AAC5F5;transform:translateY(-1px)}
#recruitModal .rchan-btn.active,#recruitModal .rf-pm-btn.on,#recruitModal .rf-status-buttons button.on{border-color:#B9D2FB;background:#EDF4FF;color:#0066cc;box-shadow:none}
#recruitModal .rf-time-mode-buttons{display:flex;gap:4px;flex:none}
#recruitModal .rf-time-mode-buttons .rchan-btn{height:26px;min-width:52px;padding:4px 8px;font-size:.6875rem}
#recruitModal .rf-time-range{min-width:0;height:26px}
#recruitModal .rf-time-field{height:26px;font-size:.7rem}
#recruitModal .rf-prod-head{margin:0;border:1px solid #DCE3EC;border-bottom:0;border-radius:8px 8px 0 0;padding:5px 8px;background:#FBFCFE}
#recruitModal .rf-opt-row{margin:0;padding:4px 7px;border:1px solid #DCE3EC;border-bottom:0;background:#FFFFFF}
#recruitModal #rf_opt_rows .rf-opt-row:last-child{border-bottom:1px solid #DCE3EC;border-radius:0 0 8px 8px}
#recruitModal .rf-opt-row .rform-input{height:27px;min-height:27px;padding:4px 6px;font-size:.6875rem}
#recruitModal .rf-pmsw{margin:0 0 6px}
#recruitModal .rf-pm-note{margin-left:7px;font-size:.6875rem}
#recruitModal .rf-prod-mode-help{min-height:28px;display:flex;align-items:center;margin:0 0 6px;padding:6px 8px;border:1px solid #DCE3EC;border-radius:6px;background:#F8FAFC;color:#64748B;font-size:.69rem;font-weight:600;line-height:1.4}
#recruitModal .rf-prod-mode-help[data-mode="opt"]{background:#F5F9FF;border-color:#CFE0FA;color:#0066cc}
#recruitModal .rf-gp{margin:0;border:1px solid #DCE3EC;border-radius:8px;background:#FCFDFF;box-shadow:none}
#recruitModal .rf-gp-head{padding:5px 7px;margin:0;border-bottom:1px solid #DCE3EC}
#recruitModal .rf-card[data-sec="prod"]{border-bottom:0}
#recruitModal .rf-product-settings{margin-top:0;border-top:0;border-bottom:1px solid #DCE3EC}
#recruitModal .rf-product-settings-head{display:none}
#recruitModal .rf-product-settings .rf-cb{padding:0}
#recruitModal .rf-product-settings .rf-hrow{border-radius:0}
#recruitModal .rf-product-settings .rf-hrow:first-of-type{border-radius:8px 8px 0 0}
#recruitModal .rf-product-settings .rf-hrow:last-child{border-radius:0 0 8px 8px}
#recruitModal .rf-fee-box{margin:0;border:1px solid #DCE3EC;border-radius:0;background:#FFFFFF}
#recruitModal .rf-card[data-sec="fee"] .rf-ch{display:none}
#recruitModal .rf-card[data-sec="fee"] .rf-cb{padding:0 0 14px}
#recruitModal .rf-fee-sw{min-height:31px;font-size:.6875rem}
#recruitModal .rf-publish-card{border-bottom:1px solid #DCE3EC}
#recruitModal .rf-publish-card .rf-ch{display:none}
#recruitModal .rf-publish-card .rf-cb{padding:12px 0 14px}
#recruitModal .rf-title-row{border:0;background:transparent;min-height:31px}
#recruitModal .rf-title-row .rf-hl{background:transparent;padding-left:0}
#recruitModal .rf-title-control{display:flex;align-items:center;gap:6px;padding:0!important}
#recruitModal .rf-title-control .rform-input{flex:1;min-width:0;height:28px}
#recruitModal .rf-status-buttons{display:flex;gap:4px;flex:none}
#recruitModal .rf-status-buttons button{white-space:nowrap}
#recruitModal .rf-publish-check-note{display:none}
#recruitModal .ig-wrap{gap:6px}
#recruitModal .ig-wrap>textarea.rform-input,#recruitModal .ig-strip{height:72px;min-height:72px}
#recruitModal .ig-strip{width:244px;border-color:#C9D6E8;border-style:dashed;border-radius:6px}
#recruitModal .ig-add,.rf-ig-empty{border-radius:5px}
#recruitModal .rf-side #rf_preview_section{margin:0 10px!important}
#recruitModal .rf-side #rf_preview_listcard{max-width:284px!important;margin:0 0 16px!important}
#recruitModal .rf-side #rf_preview_card{font-size:.7rem}
/* 결정 560 — 미리보기 카드는 눌리지 않는다. 그 칸의 인라인 pointer-events:none 은 카드 위쪽 표시(.pcard .pt-top>* = auto · js/campaign-cards.js)를
   못 막아, 배지를 누르면 카드의 onclick(location.href='campaign.html?id=…')이 직원 화면을 통째로 공고 화면으로 보냈다(쓰던 공고 창이 사라진다). */
#recruitModal #rf_preview_listcard *{pointer-events:none!important}
/* 결정 558 — 미리보기 휴대폰 틀. 안쪽은 리뷰어 화면(작은 창)이라 여기 색·글꼴이 닿지 않는다. */
#recruitModal .rfpv-phone{box-sizing:content-box;margin:2px 0 12px;border:6px solid #1d1d1f;border-radius:26px;overflow:hidden;background:#fff;min-height:220px}
#recruitModal .rfpv-phone[hidden]{display:none}
#recruitModal .rfpv-screen{width:390px;transform-origin:0 0}
#recruitModal .rfpv-screen iframe{display:block;width:390px;height:220px;border:0;background:transparent}
#recruitModal #rf_preview_section:is(.rfpv-wait,.rfpv-on) #rf_preview_legacy{display:none}
#recruitModal .rfpv-full{width:100%;min-height:32px;padding:6px 10px;border:1px solid #D5DEE9;border-radius:6px;background:#fff;color:#0066cc;font:inherit;font-size:.72rem;font-weight:700;cursor:pointer}
#recruitModal .rfpv-full:hover{background:#F2F7FF}
#recruitModal .rf-linked-reference{display:flex;align-items:center;min-height:30px;width:100%;padding:0 8px;border:1px solid #D5DEE9;border-radius:5px;background:#F7F9FC;color:#536178;font-size:.72rem;font-weight:700}
#recruitModal .rf-linked-reference:before{content:'연결됨';margin-right:6px;color:#0066cc;font-size:.6875rem;font-weight:700}
#recruitModal .rf-help{margin-top:3px;color:#6a6a6f;font-size:.6875rem;font-weight:600;line-height:1.4}
#recruitModal .rf-inline-buttons{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
#recruitModal .rf-checkline{display:flex;align-items:center;gap:7px;min-height:29px;color:#536178;font-size:.7rem;font-weight:700;cursor:pointer}
#recruitModal .rf-checkline span{color:#6a6a6f;font-size:.6875rem;font-weight:600}
#recruitModal .rf-inline-inputs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-top:6px}
#recruitModal .rf-inline-inputs label{display:grid;gap:3px;color:#64748B;font-size:.6875rem;font-weight:600}
#recruitModal .rf-advanced{padding:7px 9px;border:1px solid #DCE3EC;border-top:0;background:#FBFCFE;color:#64748B;font-size:.6875rem;font-weight:700}
#recruitModal>.modal-box>.modal-footer{display:flex}
/* 승인 시안의 중앙 편집기 수치를 그대로 사용한다. */
#recruitModal .rf-compact-main{display:flex;min-width:0;min-height:0;flex:1;overflow:hidden}
#recruitModal .rf-compact-main .editor{display:flex;min-width:0;min-height:0;flex:1;flex-direction:column}
#recruitModal .rf-compact-main .editor-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 22px 14px;border-bottom:1px solid #DCE3EC}
#recruitModal .rf-compact-main .editor-head h2{margin:0;font-size:19px;letter-spacing:0}
#recruitModal .rf-compact-main .editor-head p{margin:3px 0 0;color:#6a6a6f;font-size:11px}
#recruitModal .startup-setting-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 22px;border-bottom:1px solid #DCE3EC;background:#FFF9E8;flex:none}
#recruitModal .startup-setting-bar strong{display:block;color:#92400E;font-size:12px;font-weight:700}
#recruitModal .title-control-bar{display:grid;grid-template-columns:minmax(0,1fr);align-items:center;gap:10px;padding:0 0 12px;border-bottom:0;background:#fff}
#recruitModal .title-control-label{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:8px;min-width:0;color:#45536A;font-size:11px;font-weight:700}
#recruitModal .title-control-label input{min-width:0;width:100%;height:26px;padding:0 9px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#172033;font-size:12px;font-weight:700}
#recruitModal .rf-compact-main #editorScroller{flex:1;min-height:0;overflow-y:auto;padding:0 22px 20px;background:#fff}
#recruitModal .rf-compact-main .section{padding:17px 0 20px;border-bottom:1px solid #DCE3EC;background:transparent}
#recruitModal .rf-compact-main .rf-public-settings{padding-top:14px}
#recruitModal .rf-compact-main .section:last-of-type{border-bottom:0}
#recruitModal .rf-compact-main .section-heading{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px}
#recruitModal .rf-compact-main .section-heading h3{margin:0;color:#172033;font-size:14px;letter-spacing:0}
#recruitModal .section-hint{color:#6a6a6f;font-size:11px}.section-count{color:#0066cc;font-size:11px;font-weight:700}
#recruitModal .rf-order-deleted{margin-left:8px}
/* 공고 창 시안 3차(결정 275) — 체험단 종류 탭 · 리뷰오더 고유 항목 · 리뷰오더와 맞춰지는 항목(파란 상자 · 양방향) · 리뷰웹에서만 정하는 값 */
#recruitModal .rf-compact-main .rf-kind-tabs{display:grid;grid-template-columns:1fr 1fr;margin-top:14px;border:1px solid #DCE3EC;border-radius:8px;overflow:hidden}
#recruitModal .rf-compact-main .rf-kind-tabs span{padding:8px;text-align:center;font-size:12px;font-weight:700;color:#617087;background:#fff}
#recruitModal .rf-compact-main .rf-kind-tabs span.on{background:#007aff;color:#fff}
#recruitModal .rf-compact-main .rf-sync-box{margin-top:14px;padding:12px;border:1px solid #BFD4F6;border-radius:10px;background:#F2F7FF}
#recruitModal .rf-compact-main .rf-sync-box .section-heading{margin-bottom:6px}
#recruitModal .rf-compact-main .rf-sync-badge{padding:3px 7px;border-radius:999px;background:#E8F7EF;color:#11744A;font-size:11px;font-weight:700;white-space:nowrap}
#recruitModal .rf-compact-main .rf-order-linkbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin:0 0 10px;font-size:11px;color:#45536A}
#recruitModal .rf-compact-main .rf-order-linkbar b{color:#172033}
#recruitModal .rf-compact-main .rf-order-linkbar .rf-linkstate{font-weight:700;color:#0066cc}
#recruitModal .rf-compact-main .rf-order-linkbar .rf-linkstate.off{color:#8A5A00}
#recruitModal .rf-compact-main .rf-order-linkbar small{color:#6a6a6f}
#recruitModal .rf-compact-main .rf-sync-sub{margin-top:10px;border:1px solid #DCE3EC;border-radius:8px;overflow:hidden;background:#fff}#recruitModal .rf-compact-main .rf-sync-sub.calendar-open{overflow:visible}
#recruitModal .rf-compact-main .rf-sync-sub:first-of-type{margin-top:0}
#recruitModal .rf-compact-main .rf-sync-subhead{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;background:#F5F7FA;color:#45536A;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .rf-sync-sub .row-form,#recruitModal .rf-compact-main .rf-sync-sub .product-editor{border:0;border-radius:0}
#recruitModal .rf-compact-main .rf-sync-box[data-linked="1"] .form-row:not(.rf-local):not(.thumb-guide-row):not(#rf_workboard_display_name_row){grid-template-columns:minmax(112px,25%) minmax(0,1fr) auto}
#recruitModal .rf-compact-main .rf-sync-box[data-linked="1"] .form-row:not(.rf-local):not(.thumb-guide-row):not(#rf_workboard_display_name_row)::after{content:'양방향';align-self:center;margin:0 10px 0 4px;padding:3px 7px;border-radius:999px;background:#E8F7EF;color:#11744A;font-size:11px;font-weight:700;white-space:nowrap}
#recruitModal .rf-compact-main .rf-order-own .form-row.rf-readonly .form-control{opacity:.75}
#recruitModal .rf-compact-main .rf-order-own .rf-readonly-note{color:#6a6a6f;font-size:11px}
#recruitModal .rf-compact-main .row-form{border:1px solid #DCE3EC;border-radius:8px;overflow:hidden;background:#fff}#recruitModal .rf-compact-main .row-form.calendar-open{overflow:visible}
#recruitModal .rf-compact-main .form-row{display:grid;grid-template-columns:minmax(112px,25%) minmax(0,75%);min-height:37px;border:0;border-top:1px solid #DCE3EC;border-radius:0;background:#fff}
/* ★★ 위 display:grid 는 브라우저 기본 규칙 [hidden]{display:none} 을 **항상 이긴다**(작성자
   스타일시트가 UA 스타일시트보다 우선). 그래서 JS 가 el.hidden = true 로 접어도 줄이 그대로
   보였다(2026-08-24 신고 — 배송유형이 실배송인데 "배송 조합"·"회수 정보" 가 노출). 이 레포는
   hidden 을 여닫는 행이 늘 때마다 같은 함정을 밟으므로 **행 전체를 한 규칙으로** 막는다.
   ★ 특이성을 .rf-compact-main 까지 붙여 위 규칙보다 확실히 높인다 — 같은 특이성이면 파일
   순서(나중 규칙이 이김)에 좌우돼 CSS 를 재배치할 때 이 가림이 조용히 풀린다(이 파일에서
   이미 두 번 밟은 함정). 뒤 선택자는 legacy 레이아웃용 폴백이다. */
#recruitModal .rf-compact-main .form-row[hidden],#recruitModal .form-row[hidden]{display:none}
#recruitModal .rf-compact-main .form-row:first-child{border-top:0}
#recruitModal .rf-compact-main .form-label{display:flex;align-items:center;gap:6px;padding:6px 12px;background:#FBFCFE;color:#45536A;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .form-label small{color:#6a6a6f;font-weight:600}.required{color:#c9302c;font-style:normal}
#recruitModal .rf-compact-main .form-control{display:flex;align-items:center;min-width:0;padding:4px 8px;gap:6px}
#recruitModal .rf-compact-main .form-control>input:not([type=checkbox]),#recruitModal .rf-compact-main .form-control>textarea{min-width:0;width:100%;height:26px;padding:0 8px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#172033;font-size:11px}
#recruitModal .rf-compact-main .form-control>textarea{height:58px;padding:7px 8px;line-height:1.4;resize:vertical}
#recruitModal .rf-compact-main .form-row.tall{min-height:70px}.rf-compact-main .form-row.tall .form-label{align-items:flex-start;padding-top:12px}.rf-compact-main .form-row.tall .form-control{align-items:stretch}
#recruitModal .rf-compact-main .choice-set,#recruitModal .rf-compact-main .square-toggle{display:flex;flex-wrap:wrap;gap:4px}
#recruitModal .rf-compact-main .choice,#recruitModal .rf-compact-main .square-toggle button{min-height:26px;padding:4px 8px;border:1px solid #D6DEE9;border-radius:5px;background:#fff;color:#617087;font-size:11px;font-weight:700;line-height:1;transition:transform .18s cubic-bezier(.16,1,.3,1),border-color .18s cubic-bezier(.16,1,.3,1),background-color .18s cubic-bezier(.16,1,.3,1),box-shadow .18s cubic-bezier(.16,1,.3,1)}
#recruitModal .rf-compact-main .choice.active,#recruitModal .rf-compact-main .choice.selected,#recruitModal .rf-compact-main .square-toggle button.on,#recruitModal .rf-compact-main .square-toggle button.active{border-color:#007aff;background:#007aff;color:#fff;box-shadow:none}
#recruitModal .rf-compact-main .repurchase-control{flex-wrap:wrap}
#recruitModal .rf-compact-main .rf-multi-limit{display:inline-flex;align-items:center;gap:4px;margin-left:auto;color:#536178;font-size:11px;font-weight:700;white-space:nowrap}
#recruitModal .rf-compact-main .rf-multi-limit[hidden]{display:none}
#recruitModal .rf-compact-main .rf-multi-limit input{width:54px;height:26px;padding:0 6px;border:1px solid #C9D6E8;border-radius:6px;background:#fff;color:#172033;font-size:11px;font-weight:700;text-align:right}
#recruitModal .rf-compact-main .rf-multi-limit input:focus{border-color:#80bdff;outline:0;box-shadow:0 0 0 2px rgba(0,122,255,.12)}
#recruitModal .rf-compact-main .repurchase-custom{display:inline-flex;align-items:center;gap:4px;color:#617087;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .repurchase-custom[hidden]{display:none}
#recruitModal .rf-compact-main .repurchase-custom input{width:64px;height:26px;padding:0 7px;border:1px solid #D5DDE8;border-radius:6px;color:#172033;font-size:11px;text-align:right}
#recruitModal .rf-compact-main .repurchase-custom input:focus{border-color:#80bdff;outline:0;box-shadow:0 0 0 2px rgba(0,122,255,.12)}
#recruitModal .rf-compact-main .repurchase-help{flex:1 0 100%;margin:0;color:#6a6a6f;font-size:11px;font-weight:600;line-height:1.35}
#recruitModal .rf-compact-main .repurchase-help.is-error{color:#DC2626}
#recruitModal .rf-compact-main .channel-custom-field{display:grid;grid-template-columns:auto minmax(150px,1fr);align-items:center;gap:5px 7px;width:100%;margin-top:5px;padding:5px 7px;border:1px solid #B9D2FB;border-radius:6px;background:#F5F9FF}
#recruitModal .rf-compact-main .channel-custom-field[hidden]{display:none}
#recruitModal .rf-compact-main .rf-chat-url-field{flex:1 1 220px;min-width:180px}
#recruitModal .rf-compact-main .rf-chat-url-field[hidden]{display:none}
#recruitModal .rf-compact-main .rf-chat-url-field input{width:100%;height:26px;padding:0 8px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#172033;font-size:11px;font-weight:600;outline:none}
#recruitModal .rf-compact-main .rf-chat-url-field input::placeholder{color:#9AA7B8;font-weight:600}
#recruitModal .rf-compact-main .rf-chat-url-field input:focus{border-color:#80bdff;box-shadow:0 0 0 2px rgba(0,122,255,.12)}
#recruitModal .rf-compact-main .date-control{position:relative;display:block;width:178px}
#recruitModal .rf-compact-main .date-control>input{position:absolute!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none}
#recruitModal .rf-compact-main .date-control>button{display:flex;align-items:center;width:100%;height:26px;padding:0 7px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#172033;cursor:pointer;font-family:inherit}
#recruitModal .rf-compact-main .date-control>button:focus-visible{outline:2px solid #93C5FD;outline-offset:1px}
#recruitModal .rf-compact-main #rf_start_date_text{flex:1;text-align:left;font-size:11px;font-weight:700;letter-spacing:0}
#recruitModal .rf-compact-main .date-control>button #rf_start_day{margin-left:3px;color:#617087;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .date-control>button i{margin-left:6px;color:#44536A;font-size:12px}
#recruitModal .rf-compact-main .rf-start-calendar{position:absolute;z-index:40;top:calc(100% + 5px);left:0;width:222px;padding:10px;border:1px solid #DCE3EC;border-radius:7px;background:#fff;box-shadow:0 8px 18px rgba(15,23,42,.12)}
#recruitModal .rf-compact-main .rf-start-calendar[hidden]{display:none}
#recruitModal .rf-compact-main .rf-cal-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:7px;color:#172033;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .rf-cal-head button{width:20px;height:20px;padding:0;border:0;border-radius:4px;background:transparent;color:#53637A;cursor:pointer;font:600 15px/1 inherit}
#recruitModal .rf-compact-main .rf-cal-head button:hover{background:#EFF4FF;color:#0066cc}
#recruitModal .rf-compact-main .rf-cal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}
#recruitModal .rf-compact-main .rf-cal-weekday{padding:3px 0;color:#6a6a6f;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .rf-cal-day{height:23px;padding:0;border:0;border-radius:4px;background:transparent;color:#53637A;cursor:pointer;font:600 11px/1 inherit}
#recruitModal .rf-compact-main .rf-cal-day:hover{background:#EFF4FF;color:#0066cc}
#recruitModal .rf-compact-main .rf-cal-day.is-selected{background:#007aff;color:#fff}
#recruitModal .rf-compact-main .channel-custom-label{color:#0066cc;font-size:11px;font-weight:700;white-space:nowrap}
#recruitModal .rf-compact-main .channel-custom-field input{min-width:0;width:100%;height:25px;padding:0 7px;border:1px solid #C9DCF9;border-radius:5px;background:#fff;color:#172033;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .channel-custom-hint{grid-column:1 / -1;color:#60738F;font-size:11px;font-weight:600;line-height:1.3}
#recruitModal .rf-compact-main .linked-reference{display:flex;align-items:center;min-height:26px;width:100%;padding:0 8px;border:1px solid #D5DDE8;border-radius:6px;background:#F7F9FC;color:#536178;font-size:11px;font-weight:700}.rf-compact-main .linked-reference:before{margin-right:6px;color:#0066cc;content:'연결됨'}
#recruitModal .rf-compact-main .tag{padding:3px 5px;border-radius:4px;background:#EFF3F8;color:#59677D;font-size:11px;font-weight:700;white-space:nowrap}.rf-compact-main .tag.public{background:#EDF4FF;color:#0066cc}
#recruitModal .rf-compact-main .switch-button{position:relative;flex:0 0 32px;width:32px;height:19px;padding:0;border:0;border-radius:99px;background:#CBD5E1;cursor:pointer;transition:background-color .18s cubic-bezier(.16,1,.3,1)}#recruitModal .rf-compact-main .switch-button>span{position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(15,23,42,.22);transition:transform .18s cubic-bezier(.16,1,.3,1)}#recruitModal .rf-compact-main .switch-button.on{background:#007aff}#recruitModal .rf-compact-main .switch-button.on>span{transform:translateX(13px)}#recruitModal .rf-compact-main .form-control>strong{color:#617087;font-size:11px;font-weight:700}
#recruitModal .rf-compact-main .time-range{display:grid;grid-template-columns:1fr auto 1fr;width:100%;gap:0;position:relative}.rf-compact-main .time-field{min-width:0;width:100%;height:26px;padding:0 8px;border:1px solid #D5DDE8;background:#fff;color:#172033;font-size:11px;text-align:left}.rf-compact-main .time-field:first-child{border-radius:6px 0 0 6px}.rf-compact-main .time-field:last-of-type{border-left:0;border-radius:0 6px 6px 0}.rf-compact-main .time-range-separator{display:grid;place-items:center;min-width:18px;border-top:1px solid #D5DDE8;border-bottom:1px solid #D5DDE8;background:#fff;color:#6a6a6f;font-size:11px}
#recruitModal .rf-compact-main .product-editor{margin-top:8px;border:1px solid #DCE3EC;border-radius:8px;overflow:hidden;background:#FBFCFE}.rf-compact-main .product-head{display:grid;grid-template-columns:minmax(0,2.25fr) minmax(92px,.88fr) minmax(44px,.45fr) minmax(40px,.4fr) 58px;gap:5px;align-items:center;padding:7px 9px;border-bottom:1px solid #DCE3EC;color:#6a6a6f;font-size:11px;font-weight:700}.rf-compact-main .product-head span:nth-child(n+2){text-align:right}
#recruitModal .rf-compact-main .rf-opt-row{margin:0;padding:5px 8px;border:0;border-bottom:1px solid #E9EEF5;background:#fff}.rf-compact-main .rf-opt-row .rform-input{height:26px;min-height:26px;font-size:11px}.rf-compact-main .rf-pmsw{margin:0}.rf-compact-main .rf-prod-head[data-pm=opt]{grid-template-columns:minmax(0,1.05fr) minmax(0,1.25fr) minmax(70px,.76fr) minmax(44px,.43fr) minmax(40px,.38fr) 58px}
#recruitModal .rf-compact-main .badge-field{display:grid;gap:6px;width:100%}.rf-compact-main .badge-presets{display:flex;flex-wrap:wrap;gap:4px}.rf-compact-main .badge-presets button{min-height:24px;padding:3px 7px;border:1px solid #D8E0EB;border-radius:5px;background:#F8FAFC;color:#53637A;font-size:11px;font-weight:700;cursor:pointer;transition:background-color .16s cubic-bezier(.16,1,.3,1),border-color .16s cubic-bezier(.16,1,.3,1),color .16s cubic-bezier(.16,1,.3,1)}.rf-compact-main .badge-presets button:hover{border-color:#9EC0F8;background:#EDF4FF;color:#0066cc}.rf-compact-main .badge-presets button:focus-visible{outline:2px solid #93C5FD;outline-offset:1px}.rf-compact-main .badge-wrap{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-height:32px;width:100%;padding:4px 6px;border:1px solid #C9D6E8;border-radius:6px;background:#fff;transition:border-color .16s cubic-bezier(.16,1,.3,1),box-shadow .16s cubic-bezier(.16,1,.3,1)}.rf-compact-main .badge-wrap:focus-within{border-color:#80bdff;box-shadow:0 0 0 2px rgba(0,122,255,.12)}.rf-compact-main .badge-wrap input{flex:1;min-width:90px;height:20px;border:0!important;padding:0 3px!important;background:transparent!important}
#recruitModal .rf-compact-main .product-link-button{display:grid;place-items:center;flex:0 0 auto;height:26px;padding:0 8px;white-space:nowrap;font-size:11px;font-weight:600;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#0066cc;transition:border-color .16s ease,background-color .16s ease,box-shadow .16s ease,transform .16s ease}.rf-compact-main .thumb-product-link:hover{border-color:#007aff;background:#EFF6FF;box-shadow:0 1px 4px rgba(0,122,255,.2);transform:translateY(-1px)}.rf-compact-main .thumb-product-link:focus-visible{outline:2px solid #93C5FD;outline-offset:2px}.rf-compact-main .thumb-url-control input[type=file]{display:none}.rf-compact-main .thumb-guide-row .form-control{color:#6a6a6f;font-size:11px}
#recruitModal .rf-compact-main .rf-thumb-preview-wrap{display:inline-flex;align-items:center;gap:4px;min-width:0;padding:2px 4px;border:1px solid #D5DDE8;border-radius:6px;background:#F8FAFC;color:#64748B;font-size:11px;font-weight:700}.rf-compact-main .rf-thumb-preview-wrap img{width:30px;height:30px;object-fit:cover;border-radius:4px;background:#fff}.rf-compact-main #rf_thumb_preview_state{display:block;line-height:1.15;text-align:center;white-space:pre-line}.rf-compact-main .rf-thumb-preview-wrap.is-error{border-color:#FCA5A5;background:#FEF2F2;color:#B91C1C}
#recruitModal .rf-compact-main .rf-review-type-row .form-control{display:block}.rf-compact-main .review-type-buttons{width:100%}#recruitModal .rf-compact-main .mixed-review-composer{margin-top:7px;padding:7px;border:1px solid #DCE3EC;border-radius:6px;background:#F8FAFC}#recruitModal .rf-compact-main .mixed-review-card+.mixed-review-card{margin-top:7px;padding-top:7px;border-top:1px solid #E3E9F2}#recruitModal .rf-compact-main .mixed-review-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;color:#617087;font-size:11px}#recruitModal .rf-compact-main .mixed-review-heading strong{color:#172033}.rf-compact-main .mixed-review-total{color:#64748B;font-weight:700}.rf-compact-main .mixed-review-total.is-invalid{color:#DC2626}#recruitModal .rf-compact-main .mixed-review-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px}#recruitModal .rf-compact-main .mixed-review-grid label{display:grid;grid-template-columns:48px minmax(0,1fr);align-items:center;gap:4px;color:#617087;font-size:11px;font-weight:700}.rf-compact-main .mixed-review-type-label{white-space:nowrap;text-align:left}.rf-compact-main .mixed-review-grid input{width:100%;height:24px;min-width:0;padding:0 5px;border:1px solid #D5DDE8;border-radius:5px;text-align:right;color:#172033;font-size:11px;appearance:textfield;-moz-appearance:textfield}.rf-compact-main .mixed-review-grid input::-webkit-outer-spin-button,.rf-compact-main .mixed-review-grid input::-webkit-inner-spin-button,.rf-compact-main .rf-opt-pay::-webkit-outer-spin-button,.rf-compact-main .rf-opt-pay::-webkit-inner-spin-button,.rf-compact-main .rf-opt-rt::-webkit-outer-spin-button,.rf-compact-main .rf-opt-rt::-webkit-inner-spin-button,.rf-compact-main .rf-opt-dl::-webkit-outer-spin-button,.rf-compact-main .rf-opt-dl::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}.rf-compact-main .rf-opt-pay,.rf-compact-main .rf-opt-rt,.rf-compact-main .rf-opt-dl{appearance:textfield;-moz-appearance:textfield}
#recruitModal .rf-compact-main .product-main-url{border-top:1px solid #DCE3EC;background:#FBFCFE}.rf-compact-main .product-main-url .form-label{background:#F5F7FA}.rf-compact-main .product-main-url .form-control{gap:6px}.rf-compact-main .product-main-url input{min-width:0;flex:1}.rf-compact-main .rbadge-chip.automatic{border-color:#B9D2FB!important;background:#EDF4FF!important;color:#0066cc!important}
#recruitModal .rf-compact-main .work-compose{display:grid;grid-template-columns:minmax(220px,1fr) 128px;gap:6px;align-items:stretch;width:100%}.rf-compact-main .work-compose textarea,#recruitModal .rf-compact-main #rf_wd_inflow,#recruitModal .rf-compact-main #rf_wd_review,#recruitModal .rf-compact-main #rf_wd_notes{width:100%;min-width:220px;height:58px!important}.rf-compact-main .work-image-strip{justify-self:end;width:128px!important;height:58px;min-width:0;min-height:58px;border:1px dashed #C9D6E8;border-radius:6px;background:#FBFCFE}.rf-compact-main .advanced{margin-top:8px;border:1px solid #DCE3EC;border-radius:8px;background:#FBFCFE}.rf-compact-main .advanced summary{padding:9px 11px;color:#58667D;font-size:11px;font-weight:700;cursor:pointer}
#recruitModal .rf-compact-main .carry-strategy{gap:4px}.rf-compact-main .carry-strategy button{white-space:nowrap}
#recruitModal .rf-compact-main .ig-strip{height:58px!important;min-height:58px!important;padding:4px}
#recruitModal .rf-compact-main .footer{display:none}.rf-compact-main .footer-copy{min-width:0;flex:1;color:#6a6a6f;font-size:11px}.rf-compact-main .footer>div{display:flex;flex:0 0 auto;flex-wrap:nowrap;gap:6px;white-space:nowrap}.rf-compact-main .btn{min-height:29px;padding:6px 10px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;color:#526078;font-size:11px;font-weight:700}.rf-compact-main .footer .rf-savebtn{min-height:29px;padding:6px 10px;border-color:#007aff;background:#007aff;color:#fff;font-size:11px}
#recruitModal #rf_linked_campaign,#recruitModal #rf_linked_tab,#recruitModal #rf_delivery_type{display:none}
#recruitModal .rf-dvmix{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
#recruitModal .rf-dvmix label{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--t2,#64748b)}
#recruitModal .rf-dvmix input{width:82px}
#recruitModal .rf-dvmix-state{font-size:11.5px;font-weight:600;color:var(--t2,#64748b)}
#recruitModal .rf-dvmix-state.bad{color:#dc2626}
#recruitModal .rf-dvmix-state.ok{color:#1a7f37}
#recruitModal #rf_blog_fast_bonus_row .form-control{display:block}
#recruitModal #rf_blog_guide_row .form-control{display:block}
#recruitModal .rf-bg-on{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13px;cursor:pointer}
#recruitModal .rf-bg-fields{margin-top:8px;display:flex;flex-direction:column;gap:8px}
#recruitModal .rf-bg-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--t2,#64748b)}
#recruitModal .rf-bg-line>label:first-child{flex:none;min-width:72px;font-weight:600;color:var(--t1,#1d1d1f)}
#recruitModal .rf-bg-line .rform-input{flex:1 1 220px;min-width:0}
#recruitModal .rf-bg-line .rf-bg-num{flex:none;width:92px}
#recruitModal .rf-bg-l2{margin-left:8px;font-weight:600;color:var(--t1,#1d1d1f)}
#recruitModal .rf-bg-checks{gap:14px}#recruitModal .rf-bg-checks label{display:flex;align-items:center;gap:5px;min-width:0;font-weight:500;color:var(--t1,#1d1d1f)}
#recruitModal .rf-bfb-rows{display:flex;flex-direction:column;gap:6px;margin-bottom:6px}
#recruitModal .rf-bfb-row{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;font-size:12px;color:var(--t2,#64748b);white-space:nowrap}
#recruitModal .rf-bfb-row input{width:92px;flex:none}
#recruitModal .rf-bfb-row .rf-bfb-no{flex:none;min-width:28px;font-weight:600;color:var(--t1,#1d1d1f)}
#recruitModal .rf-bfb-row button{border:0;background:transparent;color:var(--t3,#6a6a6f);cursor:pointer;font-size:14px;line-height:1;padding:4px 6px}
#recruitModal .rf-bfb-row button:hover{color:#dc2626}
#recruitModal .rf-bfb-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
#recruitModal .rf-bfb-err{font-size:11.5px;font-weight:600;color:#dc2626;margin-top:4px}
#recruitModal .rf-dvrecall{display:flex;gap:8px;flex-wrap:wrap}
#recruitModal .rf-dvrecall input{flex:1 1 180px;min-width:0}
#recruitModal .rf-delivery-toggle{display:flex;flex-wrap:wrap;gap:4px}
#recruitModal .rf-delivery-toggle button{min-height:26px;padding:4px 8px;border:1px solid #D5DEE9;border-radius:5px;background:#fff;color:#5D6B80;font:inherit;font-size:.6875rem;font-weight:700;line-height:1;cursor:pointer;transition:background-color .16s cubic-bezier(.16,1,.3,1),border-color .16s cubic-bezier(.16,1,.3,1),color .16s cubic-bezier(.16,1,.3,1),transform .16s cubic-bezier(.16,1,.3,1)}
#recruitModal .rf-delivery-toggle button:hover{border-color:#AAC5F5;transform:translateY(-1px)}
#recruitModal .rf-delivery-toggle button.on{border-color:#B9D2FB;background:#EDF4FF;color:#0066cc}
#recruitModal .rf-parity-time-row .rf-time-control{display:flex;align-items:center;gap:6px;width:100%}
#recruitModal .rf-parity-time-row .rf-time-range{flex:1;width:auto}
#recruitModal .rf-parity-time-row .rform-label{display:none}
#recruitModal .rf-parity-date-control{display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px}
#recruitModal .rf-parity-date-control input{min-width:0;flex:1;border:0!important;background:transparent!important;cursor:pointer}
#recruitModal .rf-parity-date-control span{flex:none;color:#0066cc;font-size:.6875rem;font-weight:700}
/* ══ 선택 단위(옵션 / 옵션 없는 상품)별 유입가이드 · 상품 그룹 옵션 유무 (migration 134) ══
   복합 작업(상품A 옵션2 + 상품B 옵션없음)의 참여 선택지는 3가지이고 가이드유입이면 각각
   다른 유입가이드를 봐야 한다 — 행 아래 **항상 보이는 안내줄**을 눌러 그 선택지 전용 가이드를
   접었다 편다(2026-08-24 — 종전엔 작은 아이콘 하나뿐이라 클릭 대상인지 알아보기 어려웠다).
   ★ 마크업·위젯은 위 유입가이드 3칸(.ig-*)과 **같은 것**을 쓴다(사본 0) — 여기선 배치만 정한다. */
/* 행 끝 도구칸: 삭제/재개 한 버튼 — 🔗 가이드 입구는 아래 안내줄(.rf-ug-cta)로 옮겨 공간을 돌려준다.
   결제금액·옵션인원·일건수 칸도 함께 줄여 상품명·URL 칸에 여유를 더 준다. */
#recruitModal .rf-opt-acts{display:flex;align-items:center;justify-content:flex-end;gap:2px;min-width:0}
#recruitModal .rf-opt-row .btn-icon-sm{width:22px;height:22px;min-width:22px;flex:none;border:1px solid transparent;
  border-radius:6px;background:transparent;font-size:.6875rem;line-height:1}
#recruitModal .rf-opt-row .btn-icon-sm:hover{background:rgba(15,23,42,.06);border-color:#D5DEE9}
#recruitModal .rf-pm-opt .rf-prod-head[data-pm="opt"],#recruitModal .rf-pm-opt .rf-opt-row{grid-template-columns:18px minmax(0,1.18fr) minmax(0,1fr) .64fr .46fr .46fr 26px}
/* ★ 옵션 없는 작업(none) 모드에는 선택지 전용 가이드가 없다 — 그 모드는 옵션 원장을 만들지
   않으므로(readOptRows 가 빈 배열) 여기서 적어도 저장되지 않는다(조용한 소실 금지).
   ★★ 특이성을 아래 .rf-unit>.rf-ug-cta{display:flex} 선언보다 한 단계 높여 둔다 —
   같은 특이성이면 파일 순서(나중 규칙이 이김)에 좌우돼, CSS 를 재배치할 때 이 가림이
   조용히 풀린다(실측으로 잡음 — 이 파일 안에 백틱을 쓰면 템플릿 리터럴이 거기서 끊기므로
   이 주석에도 백틱은 쓰지 않는다). */
#recruitModal .rf-pm-none .rf-unit>.rf-ug-cta{display:none}
/* 🧩 선택지 리뷰 조합 접이줄 — 유입가이드 줄과 같은 규격(아이콘/글자/상태/화살표 클래스 공용).
   노출 판정은 JS 가 한다(혼합 + 옵션 원장 모드일 때만 rf-mx-on) — CSS 로 두 조건을 겹쳐 두면
   특이성 순서에 좌우돼 조용히 풀린다. */
#recruitModal .rf-unit>.rf-mx-cta{display:none;align-items:center;gap:7px;width:100%;border:none;border-top:1px solid #E9EEF5;background:#F8FAFC;padding:6px 10px;cursor:pointer;font-family:inherit;text-align:left}
#recruitModal .rf-mx-on .rf-unit>.rf-mx-cta{display:flex}
#recruitModal .rf-unit>.rf-mx-cta:hover{background:#EFF3F8}
#recruitModal .rf-unit>.rf-mx-cta.ok{background:#E8F7F1;border-top-color:#8ED9BE}
#recruitModal .rf-unit>.rf-mx-cta.ok .rf-ug-cta-st{color:#0B7A5B}
#recruitModal .rf-unit>.rf-mx-cta.ng{background:#FEF2F2;border-top-color:#FCA5A5}
#recruitModal .rf-unit>.rf-mx-cta.ng .rf-ug-cta-st{color:#C2323B}
#recruitModal .rf-unit.mx-on>.rf-mx-cta .rf-ug-cta-ar{transform:rotate(180deg)}
#recruitModal .rf-unit>.rf-mx{display:none}
#recruitModal .rf-mx-on .rf-unit.mx-on>.rf-mx{display:block;padding:9px 11px 10px;border-top:1px solid #E9EEF5;background:#FBFCFE}
#recruitModal .rf-mx-h{display:flex;align-items:center;gap:8px;margin-bottom:7px}
#recruitModal .rf-mx-ttl{font-size:.72rem;font-weight:700;color:#172033}
#recruitModal .rf-mx-base{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.6875rem;font-weight:700;color:#617087}
#recruitModal .rf-mx-auto{flex:none;border:1px solid #DCE3EC;background:#fff;border-radius:6px;padding:4px 9px;font-size:.6875rem;font-weight:700;color:#334155;cursor:pointer;font-family:inherit}
#recruitModal .rf-mx-auto:hover{border-color:#B9C6DC;background:#F8FAFD}
#recruitModal .rf-mx-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px}
#recruitModal .rf-mx-grid label{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:4px;font-size:.6875rem;font-weight:700;color:#617087}
#recruitModal .rf-mx-grid input{width:100%;min-width:0;height:26px;padding:0 6px;border:1px solid #D5DDE8;border-radius:5px;text-align:right;font-size:.72rem;font-weight:600;color:#172033;font-family:inherit;appearance:textfield;-moz-appearance:textfield}
#recruitModal .rf-mx-grid input::-webkit-outer-spin-button,#recruitModal .rf-mx-grid input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}
#recruitModal .rf-mx-bal{margin-top:7px;border-radius:6px;padding:5px 8px;font-size:.6875rem;font-weight:700;border:1px solid transparent}
#recruitModal .rf-mx-bal.ok{background:#E8F7F1;border-color:#8ED9BE;color:#0B7A5B}
#recruitModal .rf-mx-bal.ng{background:#FEF2F2;border-color:#FCA5A5;color:#C2323B}
#recruitModal .rf-mx-bal.warn{background:#FFFBEB;border-color:#FCD34D;color:#92400E}
/* 행이 .rf-unit 껍데기에 들어가면서 '#rf_opt_rows .rf-opt-row:last-child' 가 안 맞는다 */
#recruitModal #rf_opt_rows .rf-unit:last-child>.rf-opt-row{border-bottom:1px solid #DCE3EC;border-radius:0 0 8px 8px}
/* 안내줄이 이제 항상 보여 그 줄이 시각적으로 마지막 줄이다 — 패널이 열려 있을 땐(ug-on) 패널이 그 자리를 넘겨받는다 */
#recruitModal #rf_opt_rows .rf-unit:last-child>.rf-ug-cta{border-bottom:1px solid #DCE3EC}
#recruitModal #rf_opt_rows .rf-unit:last-child:not(.ug-on)>.rf-ug-cta{border-radius:0 0 8px 8px}
/* 상품 그룹 머리 = 상품명 · 옵션 유무 · 총인원 · 삭제(4칸 — 종전 3칸이면 삭제가 칸 밖으로 나간다) */
#recruitModal .rf-gp-head{grid-template-columns:minmax(0,1fr) auto .62fr 26px}
#recruitModal .rf-gp-unit,#recruitModal .rf-gp-inflow{display:inline-flex;flex:none}
#recruitModal .rf-gp-unit button,#recruitModal .rf-gp-inflow button{min-height:24px;padding:4px 8px;border:1px solid #D5DEE9;background:#fff;color:#5D6B80;
  font:inherit;font-size:.6875rem;font-weight:700;line-height:1;cursor:pointer}
#recruitModal .rf-gp-unit button:first-child,#recruitModal .rf-gp-inflow button:first-child{border-radius:5px 0 0 5px}
#recruitModal .rf-gp-unit button:last-child,#recruitModal .rf-gp-inflow button:last-child{border-radius:0 5px 5px 0;border-left:0}
#recruitModal .rf-gp-unit button.on,#recruitModal .rf-gp-inflow button.on{border-color:#B9D2FB;background:#EDF4FF;color:#0066cc}
/* 결정 333 — 상품마다 유입방식. 상품이 하나뿐이면 위 「유입 방식」 하나로 충분해 카드 선택은 숨긴다 */
#recruitModal #rf_opt_wrap.rf-cards:not(.rf-multi) .rf-gp-inflow{display:none}
#recruitModal .rf-inflow-mixed{margin:4px 0 8px;padding:5px 7px;border-radius:6px;font-size:11px;font-weight:700;line-height:1.5;background:#FFF7ED;color:#9A3412;border:1px solid #FED7AA}
/* 옵션 없는 상품 그룹: 옵션명 칸은 쓰지 않는다. ★ 칸을 **없애지 않고 잠근다** —
   머리줄은 그룹마다가 아니라 표 위에 한 줄뿐이라, 칸을 지우면 그 그룹만 열이 어긋난다. */
#recruitModal .rf-gp-noopt .rf-opt-name{pointer-events:none;opacity:.45;background:#F4F6FA}
#recruitModal .rf-gp-noopt .rf-gp-add{display:none}
/* 🔗 이 옵션 전용 유입가이드 — 행 아래 항상 보이는 안내줄(클릭 대상임이 글자로 드러난다).
   ★★ 2026-08-24 2차(사용자 신고 "버튼이 너무 좁아") — 안내줄·패널을 canonical 3칸(유입/리뷰/특이,
   나란히 58px로 좁게 배치)보다 여유 있게 키운다. 옵션 행 아래는 폭 제약이 없어 이렇게 키워도
   다른 칸을 밀지 않는다. 글도 위, 사진도 아래로 쌓아 한 장 한 장이 더 잘 보이게 한다. */
#recruitModal .rf-unit>.rf-ug-cta{display:flex;align-items:center;gap:7px;width:100%;padding:9px 11px;
  border:0;border-bottom:1px solid #E9EEF5;background:#FBFCFE;color:#5D6B80;font:inherit;font-size:.74rem;
  font-weight:700;line-height:1.3;cursor:pointer;text-align:left;transition:background-color .14s ease,color .14s ease}
#recruitModal .rf-unit>.rf-ug-cta:hover{background:#EFF3F8;color:#0066cc}
#recruitModal .rf-ug-cta-ic{flex:none;font-size:.92rem}
#recruitModal .rf-ug-cta-tx{flex:none;color:#45536A;font-weight:700;font-size:.76rem}
#recruitModal .rf-ug-cta-st{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#6a6a6f;font-size:.6875rem}
#recruitModal .rf-ug-cta-ar{flex:none;color:#6a6a6f;font-size:.6875rem;transition:transform .16s ease}
#recruitModal .rf-unit.ug-on>.rf-ug-cta .rf-ug-cta-ar{transform:rotate(180deg)}
#recruitModal .rf-unit>.rf-ug-cta.has{background:#EDF4FF;border-bottom-color:#B9D2FB}
#recruitModal .rf-unit>.rf-ug-cta.has .rf-ug-cta-st{color:#0066cc}
/* 패널 자체는 평소 접힘, 안내줄을 눌러야(ug-on) 펼쳐진다 */
#recruitModal .rf-unit>.rf-ug{display:none}
#recruitModal .rf-unit.ug-on>.rf-ug{display:block;padding:10px 11px 11px;border-bottom:1px solid #E9EEF5;background:#F8FAFC}
#recruitModal .rf-unit.ug-on:last-child>.rf-ug{border-radius:0 0 8px 8px}
#recruitModal .rf-ug-h{display:flex;align-items:center;gap:6px;margin-bottom:7px;color:#3E4D64;font-size:.76rem;font-weight:700}
#recruitModal .rf-ug-note{color:#6a6a6f;font-size:.6875rem;font-weight:600}
/* ★★ 결정 278(D4 「나」 · 사용자 확정 2026-10-22) — 선택지 가이드 = 글 칸 하나 + 그 사이 사진 줄.
   종전(사진 스트립 왼쪽 · 글 오른쪽, 2026-08-25 3차 통일)을 대체한다 — 인트라넷 리뷰오더도 같은 모양으로 바꾼다.
   글 칸은 자동 높이(쓰는 만큼 자란다) · 사진 줄마다 위로·아래로·빼기 · 아래에 「여기에 사진 넣기」. */
#recruitModal .rf-ug .ug-doc{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid #C9D6E8;border-radius:8px;background:#fff}
#recruitModal .rf-ug .ug-doc:focus-within{border-color:#80bdff}
#recruitModal .rf-ug .ug-seg{display:block;width:100%;min-height:30px;margin:0;padding:3px 2px;border:0;outline:0;resize:none;overflow:hidden;
  background:transparent;font:inherit;font-size:.8rem;line-height:1.6;color:#0F172A;box-shadow:none}
#recruitModal .rf-ug .ug-pic{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid #9DBDF2;border-radius:8px;background:#F2F7FF}
#recruitModal .rf-ug .ug-pic.up{opacity:.7}
#recruitModal .rf-ug .ug-pic.bad{border-color:#FCA5A5;background:#FEF2F2}
#recruitModal .rf-ug .ug-pic-th{flex:none;width:44px;height:58px;padding:0;border:1px solid #CBD5E1;border-radius:6px;overflow:hidden;background:#F1F5F9;cursor:zoom-in}
#recruitModal .rf-ug .ug-pic-th img{width:100%;height:100%;object-fit:cover;display:block}
#recruitModal .rf-ug .ug-pic-tx{flex:1;min-width:0;font-size:.74rem;color:#334155}
#recruitModal .rf-ug .ug-pic-tx span{color:#64748B}
#recruitModal .rf-ug .ug-pic.bad .ug-pic-tx span{color:#B42318}
#recruitModal .rf-ug .ug-btn{flex:none;height:28px;padding:0 9px;border:1px solid #CBD5E1;border-radius:6px;background:#fff;color:#334155;
  font:inherit;font-size:.7rem;font-weight:600;cursor:pointer}
#recruitModal .rf-ug .ug-btn:hover:not(:disabled){border-color:#80bdff;color:#0066cc}
#recruitModal .rf-ug .ug-btn:disabled{opacity:.4;cursor:default}
#recruitModal .rf-ug .ug-btn.del{color:#B42318;border-color:#F4C3C3}
#recruitModal .rf-ug .ug-tools{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
#recruitModal .rf-ug .ug-ins{height:32px;padding:0 12px;border:1px solid #007aff;border-radius:8px;background:#007aff;color:#fff;
  font:inherit;font-size:.72rem;font-weight:700;cursor:pointer}
#recruitModal .rf-ug .ug-ins small{font-weight:600;opacity:.85}
#recruitModal .rf-ug .ug-add{height:32px;padding:0 12px;border:1px dashed #9DBDF2;border-radius:8px;background:#F2F7FF;color:#0066cc;
  font:inherit;font-size:.72rem;font-weight:700;cursor:pointer}
#recruitModal .rf-ug .ug-ins:disabled,#recruitModal .rf-ug .ug-add:disabled{opacity:.5;cursor:default}
#recruitModal .rf-ug.drag .ug-doc{border-color:#007aff;background:#F5F9FF}
#recruitModal .rf-ug .ug-mirror{display:none!important}
#recruitModal .rf-ug-max{margin-left:auto;color:#64748B;font-size:.6875rem;font-weight:600}
@media (max-width:1060px){#recruitModal .rf-side{display:none}#recruitModal .rf-rail{width:160px}}
@media (min-width:781px) and (max-width:900px){#recruitModal .rf-rail{display:flex}}
@media (max-width:780px){#recruitModal .rf-rail{display:none}#recruitModal .modal-body{padding:0 12px 16px!important}#recruitModal .rf-hrow{grid-template-columns:1fr;border-radius:0!important}#recruitModal .rf-hrow .rf-hl{border-bottom:1px solid #E7ECF3;padding:6px 7px}#recruitModal .rf-title-control{flex-wrap:wrap}#recruitModal .rf-status-buttons{width:100%}#recruitModal .rf-status-buttons button{flex:1}#recruitModal .ig-strip{width:100%}}
/* ── 결정 277 상품 카드(사용자 확정 2026-10-22 「1.나」) — 인트라넷 리뷰오더 상품 카드와 같은 모양 ──
   머리(상품 N · 옵션 없음/있음 · 쇼핑몰에서 가져오기 · 삭제) → 상품명·상품 메인 URL → (옵션 없음) 결제금액·모집인원·일건수 /
   (옵션 있음) 옵션 줄(옵션 URL·1차 옵션·결제금액·모집인원·일건수·+·×) → 줄마다 「가이드유입」 상자(접지 않음) → 리뷰 조합 → 상품 사진(리뷰웹 전용).
   ★ id 셀렉터 둘로 앞선 규칙(진행상품 표 시절 격자)보다 우선한다 — 그 규칙들은 옛 화면 호환으로 남아 있다. */
#recruitModal #rf_opt_wrap.rf-cards .rf-prod-head{display:none}
#recruitModal .rf-dual-editor{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:12px;font-size:12px;color:#334155}
#recruitModal .rf-dual-notice,#recruitModal .rf-dual-total,#recruitModal .rf-dual-error,#recruitModal .rf-dual-preview,#recruitModal .rf-dual-legacy{grid-column:1/-1}
@media(max-width:680px){#recruitModal .rf-dual-editor{grid-template-columns:minmax(0,1fr)}}
#recruitModal .rf-dual-channel{display:grid;gap:8px;padding:10px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;min-width:0}
#recruitModal .rf-dual-channel .rf-f{display:grid;gap:5px;min-width:0}
#recruitModal .rf-dual-channel textarea{min-height:58px;resize:vertical}
#recruitModal .rf-dual-channel input,#recruitModal .rf-dual-channel textarea{width:100%;box-sizing:border-box}
#recruitModal .rf-dual-preview,#recruitModal .rf-dual-legacy{white-space:pre-wrap;overflow-wrap:anywhere;min-width:0;margin:0;font:inherit;line-height:1.6}
#recruitModal .rf-dual-total{font-weight:600}
#recruitModal .rf-dual-error{color:#B45309;font-size:12px;line-height:1.6}
#recruitModal .rf-dual-notice{color:#64748B;line-height:1.6}
#recruitModal #rf_opt_wrap.rf-cards .rf-dual-card .rf-gp-shop,#recruitModal #rf_opt_wrap.rf-cards .rf-dual-card .rf-gp-inflow{display:none}
#recruitModal #rf_opt_wrap.rf-cards #rf_opt_rows{display:grid;gap:10px;padding:10px;background:#F7F9FC}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp{margin:0;padding:12px 12px 10px;border:1px solid #D5DDE8;border-radius:10px;background:#fff;box-shadow:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0;margin:0 0 10px;border:0}
#recruitModal #rf_opt_wrap.rf-cards .rf-card-no{flex:none;font-size:.8rem;font-weight:700;color:#172033;letter-spacing:0}
#recruitModal #rf_opt_wrap.rf-cards .rf-card-sp{flex:1 1 auto}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-total{flex:none;font-size:.6875rem;font-weight:700;color:#617087}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-gp-total{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-shop{flex:none;height:28px;padding:0 11px;border:1px solid #BFD4F6;border-radius:6px;background:#F2F7FF;color:#0066cc;font:inherit;font-size:.6875rem;font-weight:700;cursor:pointer}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-shop:hover{background:#E6F0FF;border-color:#9DBDF2}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-del{flex:none;height:28px;padding:0 10px;border:1px solid #F1C4C4;border-radius:6px;background:#fff;color:#D14343;font:inherit;font-size:.6875rem;font-weight:700;cursor:pointer}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-del:hover{background:#FEF2F2}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-del[hidden]{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-card-main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr);gap:10px;margin:0 0 10px}
#recruitModal #rf_opt_wrap.rf-cards .rf-f{display:flex;flex-direction:column;gap:3px;min-width:0;margin:0}
#recruitModal #rf_opt_wrap.rf-cards .rf-f-l{font-size:.6875rem;font-weight:700;color:#617087;white-space:nowrap}
#recruitModal #rf_opt_wrap.rf-cards .rf-f-l b{color:#c9302c;font-weight:700;margin-left:1px}
#recruitModal #rf_opt_wrap.rf-cards .rf-f .rform-input{height:32px;min-height:32px;margin:0;padding:5px 9px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;font-size:.74rem;font-weight:600;color:#172033}
#recruitModal #rf_opt_wrap.rf-cards .rf-f .rform-input:focus{border-color:#007aff;box-shadow:0 0 0 3px rgb(39 105 223 / .11);outline:0}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-body{display:grid;gap:8px}
#recruitModal #rf_opt_wrap.rf-cards .rf-unit{border:1px solid #E3E9F1;border-radius:9px;background:#FBFCFE;overflow:hidden}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1.35fr) minmax(0,.8fr) minmax(0,.66fr) minmax(0,.56fr) auto;gap:7px;align-items:end;margin:0;padding:9px 10px;border:0!important;border-radius:0!important;background:transparent}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row::before{content:none;display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-prod{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-f-url,#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-f-name{display:flex}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-url,#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-name{display:block}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-pay,#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-rt,#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-opt-dl{text-align:right}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-hint{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-acts{display:flex;align-items:center;gap:4px;height:32px}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-acts .btn-icon-sm{width:28px;height:28px;min-width:28px;border:1px solid #D5DDE8;border-radius:6px;background:#fff;font-size:.8rem;font-weight:700;color:#0066cc}
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-acts .rf-opt-del{color:#D14343;border-color:#F1C4C4}
/* 옵션 없는 상품 카드 — 줄은 결제금액·모집인원·일건수만(그 줄 주소는 상품 메인 URL) */
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-unit{border:0;border-radius:0;background:transparent}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-row{grid-template-columns:minmax(0,150px) minmax(0,110px) minmax(0,90px) minmax(0,1fr) auto;padding:0 0 10px}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-row .rf-f-url,#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-row .rf-f-name{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-hint{display:block;align-self:center;padding-top:16px;font-size:.6875rem;font-weight:600;color:#6a6a6f;min-width:0}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-plus,#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-del{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-add{display:inline-flex;align-items:center;margin:8px 0 0;height:28px;padding:0 11px;border:1px dashed #C9D4E3;border-radius:6px;background:#fff;color:#45536A;font:inherit;font-size:.6875rem;font-weight:700;cursor:pointer}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-gp-add{display:none}
/* 가이드유입 상자 — 접지 않는다(인트라넷과 같다). 링크유입 공고는 빈 상자만 접는다(값은 그대로) */
#recruitModal #rf_opt_wrap.rf-cards .rf-unit>.rf-ug-cta{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-unit>.rf-ug{display:block;margin:0 10px 10px;padding:9px 10px 10px;border:1px solid #E3E9F1;border-radius:8px;background:#fff}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-unit>.rf-ug{margin:0 0 10px}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp[data-eff-inflow="link"] .rf-unit:not(.ug-has)>.rf-ug{display:none}
#recruitModal #rf_opt_wrap.rf-cards .rf-ug-h{display:flex;align-items:center;justify-content:space-between;margin:0 0 8px;font-size:.72rem;font-weight:700;color:#3E4D64}
#recruitModal #rf_opt_wrap.rf-cards .rf-ug-badge{padding:2px 8px;border-radius:999px;background:#EEF2F7;color:#6a6a6f;font-size:.6875rem;font-weight:700}
#recruitModal #rf_opt_wrap.rf-cards .rf-unit.ug-has .rf-ug-badge{background:#E8F1FF;color:#0066cc}
/* 리뷰 조합 — 혼합일 때 줄 아래에 펼쳐 둔다(접이줄 없음) */
#recruitModal #rf_opt_wrap.rf-cards .rf-unit>.rf-mx-cta{display:none}
#recruitModal #rf_opt_wrap.rf-cards.rf-mx-on .rf-unit>.rf-mx{display:block;margin:0 10px 10px;padding:9px 10px;border:1px solid #E3E9F1;border-radius:8px;background:#fff}
#recruitModal #rf_opt_wrap.rf-cards.rf-mx-on .rf-gp-noopt .rf-unit>.rf-mx{margin:0 0 10px}
/* 상품 사진(리뷰웹 전용) — 줄 맨 아래 한 줄 */
#recruitModal #rf_opt_wrap.rf-cards .rf-opt-thumb-line{margin:0 10px 10px!important}
#recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-thumb-line{margin:0 0 6px!important}
@media (max-width:900px){
  #recruitModal #rf_opt_wrap.rf-cards .rf-card-main{grid-template-columns:1fr}
  #recruitModal #rf_opt_wrap.rf-cards .rf-opt-row{grid-template-columns:repeat(3,minmax(0,1fr))}
  #recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-f-url,#recruitModal #rf_opt_wrap.rf-cards .rf-opt-row .rf-f-name{grid-column:span 3}
  #recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-row{grid-template-columns:repeat(3,minmax(0,1fr))}
  #recruitModal #rf_opt_wrap.rf-cards .rf-gp-noopt .rf-opt-hint{grid-column:span 3;padding-top:0}
}
@media (prefers-reduced-motion:reduce){#recruitModal .rf-step,#recruitModal .rchan-btn,#recruitModal .rf-pm-btn,#recruitModal .rf-status-buttons button{transition:none}}
`;
  function injectCss() {
    if (document.getElementById('recruit-modal-css')) return;
    var st = document.createElement('style');
    st.id = 'recruit-modal-css';
    st.textContent = SHELL_CSS + '\n' + CSS;
    document.head.appendChild(st);
  }

  /* ═══════════════════════════════════════════════════════════════
     v2 섹션 배치 — 레일 = 배치 편집기
     · 고정 2: link(맨 위 — 모든 자동값의 전제) / pub(맨 아래 — 저장 직전 확인)
     · 자유 5: prod / cond / fee / info / work — 레일 ⠿ 드래그로 재배치
     · 저장: localStorage.rf_layout_v1 (관리자별·브라우저별 — 서버 변경 0).
       알 수 없는 키는 무시, 빠진 키는 기본 순서 위치로 붙여 버전업에도 안전.
       저장 실패는 기본 순서 폴백(fail-soft).
     · 레거시 공고: 참여형 전용 카드(display:none)는 레일에서도 빠지고 번호가 다시 매겨진다.
       index-recruit 의 onParticipationToggle 이 RecruitModal.refreshRail() 을 불러 동기화.
     ═══════════════════════════════════════════════════════════════ */
  function _mBody() { return document.getElementById('editorScroller'); }
  function _mCard(k) { var b = _mBody(); return b ? b.querySelector('[data-sec="' + k + '"]') : null; }

  /** 최종안 레일은 정해진 발행 순서를 안내한다. 입력 중 목차를 드래그해 바꾸지 않는다. */
  function applyLayout() { renderRail(); }

  function renderRail() {
    var rail = document.getElementById('rfRailList'), b = _mBody();
    if (!rail || !b) return;
    Array.prototype.forEach.call(rail.querySelectorAll('[data-rf-step]'), function (item) {
      var card = _mCard(item.getAttribute('data-rf-step'));
      item.hidden = !card || card.style.display === 'none';
    });
    bindRail(rail);
    updateRailMarks();
  }

  function scrollRailToCard(card) {
    var body = _mBody();
    if (!body || !card) return;
    var top = card.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 10;
    body.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }

  function bindRail(rail) {
    if (rail._rfFinalNav) return;
    rail._rfFinalNav = 1;
    Array.prototype.forEach.call(rail.querySelectorAll('[data-rf-step]'), function (it) {
      var key = it.getAttribute('data-rf-step');
      it.addEventListener('click', function () {
        var c = _mCard(key);
        if (c) { scrollRailToCard(c); setActiveRail(key); }
      });
    });
  }

  /* ── 레일 상태 표시(● 필수 미입력 · ⚠ 경고 · ✓ 입력됨) — 가벼운 판정만(진실은 저장 시 서버 게이트) ── */
  function _val(id) {
    var el = document.getElementById(id);
    return el && el.value ? String(el.value).trim() : '';
  }
  function _railMark(key) {
    switch (key) {
      case 'link':
        /* ★ 팀채팅방은 필수가 아니다(2026-08-25) — 여기서만 요구하면 시작 설정 줄과 갈린다. */
        return (_val('rf_manager') && _val('rf_channel')) ? 'ok' : 'req';
      case 'prod': { var r = document.getElementById('rf_opt_rows'); return (r && r.children.length) ? 'ok' : ''; }
      case 'cond': return (_val('rf_start_date') || _val('rf_window_start')) ? 'ok' : '';
      case 'fee':  return _val('rf_review_fee') ? 'ok' : '';
      case 'work': return _val('rf_wd_review') ? 'ok' : '';
    }
    return '';
  }
  function updateRailMarks() {
    var rail = document.getElementById('rfRailList');
    if (!rail) return;
    Array.prototype.forEach.call(rail.querySelectorAll('.rf-rmk'), function (mk) {
      var s = _railMark(mk.getAttribute('data-mk'));
      if (s === 'ok') { mk.className = 'rf-rmk okk'; mk.textContent = '✓'; mk.title = '입력됨'; }
      else if (s === 'req') { mk.className = 'rf-rmk req'; mk.textContent = '●'; mk.title = '필수 미입력'; }
      else if (s && s.indexOf('warn:') === 0) { mk.className = 'rf-rmk wrn'; mk.textContent = '⚠' + s.slice(5); mk.title = '자동 점검 경고'; }
      else { mk.className = 'rf-rmk'; mk.textContent = ''; mk.title = ''; }
    });
    var check = document.getElementById('rf_part_check');
    var score = document.getElementById('rf_side_audit_score');
    if (score) {
      var body = (check && check.textContent) || '';
      var warnings = (body.match(/[⚠⛔]/g) || []).length;
      score.textContent = warnings ? ('!' + warnings) : '✓';
      score.className = warnings ? 'warn' : 'ok';
    }
  }
  function setActiveRail(key) {
    var rail = document.getElementById('rfRailList');
    if (!rail) return;
    Array.prototype.forEach.call(rail.querySelectorAll('[data-rf-step]'), function (it) {
      it.classList.toggle('on', it.getAttribute('data-rf-step') === key);
    });
  }

  /* 입력 변화 → 상태 표시 갱신(디바운스) + 본문 스크롤 → 현재 섹션 하이라이트(스크롤 스파이) */
  function bindLive() {
    var m = document.getElementById('recruitModal');
    if (!m || m._rfLive) return;
    m._rfLive = 1;

    // Workdesk mounts this shared modal dynamically.  Delegate the save action
    // from the mounted shell so it remains reliable even when inline handlers
    // are isolated by the host page's script scope.
    m.addEventListener('click', function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest('#recruitSaveBtn, #recruitSaveBtnInline')
        : null;
      if (!target) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (typeof window.saveRecruitPost === 'function') window.saveRecruitPost();
      else if (typeof window.recruitSaveBlock === 'function') {
        window.recruitSaveBlock('저장 기능을 불러오지 못했습니다. 새로고침 후 다시 시도해주세요.');
      }
    }, true);
    var t = null;
    var kick = function () { clearTimeout(t); t = setTimeout(updateRailMarks, 180); };
    m.addEventListener('input', kick);
    m.addEventListener('change', kick);
    var b = _mBody();
    if (b) {
      b.addEventListener('scroll', function () {
        if (b._rfTick) return;
        b._rfTick = 1;
        requestAnimationFrame(function () {
          b._rfTick = 0;
          var top = b.scrollTop + 60, act = null;
          Array.prototype.forEach.call(b.querySelectorAll('[data-sec]'), function (c) {
            if (c.style.display === 'none') return;
            if (c.offsetTop <= top) act = c.getAttribute('data-sec');
          });
          // 게시 영역은 최상단에 고정하지만 왼쪽 단계에는 넣지 않는다.
          // 최상단 스크롤에서는 첫 단계(연결 · 기본)를 선택 상태로 유지한다.
          if (act === 'pub' || act === 'fee') act = 'link';
          if (act === 'work') act = 'prod';
          if (act) setActiveRail(act);
        });
      });
    }
  }

  /* 레거시 공고 → 참여형 전환(안내 카드의 버튼) — hidden 체크박스를 켜고 기존 토글을 태운다 */
  // ★ 마크업의 oninput 이 부르므로 전역 노출 필수(없으면 조용히 ReferenceError).
  window.rfSyncDeliveryDetail = rfSyncDeliveryDetail;

  window.rfLegacyConvert = function () {
    var pe = document.getElementById('rf_participation');
    if (!pe) return;
    pe.checked = true;
    if (typeof window.onParticipationToggle === 'function') window.onParticipationToggle(true);
  };

  /* ═══════════════════════════════════════════════════════════════
     저장 결과 안내 — 화면 가운데 카드 + 페이드아웃 (시안 C 확정)
     ───────────────────────────────────────────────────────────────
     ★★ 렌더러는 **여기 한 벌**이다(사본 금지) — 모달 마크업·CSS 가 이 모듈에
        있고 admin.html · workdesk.html 이 같은 모듈을 쓴다. 사본을 두면
        한쪽 화면에서만 안내가 안 뜬다(레포에서 이미 밟은 함정).
     ★★ 마운트는 **body 직속** + z-index 는 모달(5000)보다 위. 뷰 스크롤
        컨테이너 안에 넣으면 오버레이가 화면 흐름에 섞인다.
     ★  성공 안내만 자동으로 사라진다. 차단·실패는 rf-blockbar 로 모달 안에
        남긴다 — 사라지면 원인을 다시 읽을 방법이 없다.
     ═══════════════════════════════════════════════════════════════ */
  /* ★ box-sizing 을 스스로 정한다 — 이 오버레이는 body 직속이라 호스트 리셋(admin.html 은
     `*{box-sizing:border-box}`, 없는 화면도 있다)에 따라 카드 폭이 340px ↔ 392px 로 갈린다(실측). */
  var FB_CSS = `#campSaveFb,#campSaveFb *{box-sizing:border-box}
#campSaveFb{position:fixed;inset:0;z-index:6000;display:flex;align-items:center;justify-content:center;
  pointer-events:none;padding:20px}
#campSaveFb .csfb-box{background:#fff;border-radius:16px;border:1px solid #E6EAF0;padding:20px 26px;max-width:340px;line-height:1.5;
  display:flex;flex-direction:column;align-items:center;gap:9px;text-align:center;
  box-shadow:0 12px 40px rgba(16,24,40,.20),0 2px 8px rgba(16,24,40,.10);
  font-family:"Apple SD Gothic Neo","Pretendard","Noto Sans KR",system-ui,sans-serif;color:#101828;
  animation:csfbIn .22s cubic-bezier(.2,.85,.3,1)}
/* word-break:keep-all — 없으면 '공고'가 '공 / 고'로 갈린다(실측) */
#campSaveFb .csfb-msg{font-size:.88rem;font-weight:700;letter-spacing:0;line-height:1.45;word-break:keep-all}
#campSaveFb .csfb-sub{font-size:.72rem;font-weight:600;color:#667085}
#campSaveFb .csfb-list{margin-top:2px;display:flex;flex-direction:column;gap:3px;width:100%}
#campSaveFb .csfb-li{display:flex;align-items:center;gap:6px;font-size:.72rem;font-weight:600;color:#334155;
  background:#F5F8FC;border:1px solid #E6EAF0;border-radius:7px;padding:4px 9px;text-align:left}
#campSaveFb .csfb-li i{width:5px;height:5px;border-radius:50%;background:#007aff;flex:none}
#campSaveFb .csfb-more{font-size:.7rem;font-weight:600;color:#6a6a6f}
#campSaveFb.out{animation:csfbOut .44s ease forwards}
#campSaveFb .csfb-ring{width:46px;height:46px;flex:none}
#campSaveFb .csfb-ring circle{fill:none;stroke:#16A34A;stroke-width:4;stroke-linecap:round}
#campSaveFb .csfb-ring .bg{stroke:#D9F2E2}
#campSaveFb .csfb-ring .fg{stroke-dasharray:151;stroke-dashoffset:151;transform:rotate(-90deg);transform-origin:50% 50%;
  animation:csfbRing .5s cubic-bezier(.3,.9,.3,1) forwards}
#campSaveFb .csfb-ring path{fill:none;stroke:#16A34A;stroke-width:4.5;stroke-linecap:round;stroke-linejoin:round;
  stroke-dasharray:34;stroke-dashoffset:34;animation:csfbTick .32s .24s ease forwards}
@keyframes csfbIn{from{opacity:0;transform:translateY(10px) scale(.96)}to{opacity:1;transform:none}}
@keyframes csfbOut{to{opacity:0;transform:translateY(-6px) scale(.985)}}
@keyframes csfbRing{to{stroke-dashoffset:0}}
@keyframes csfbTick{to{stroke-dashoffset:0}}
@media (prefers-reduced-motion: reduce){
  #campSaveFb .csfb-box{animation:none}
  #campSaveFb .csfb-ring .fg,#campSaveFb .csfb-ring path{animation:none;stroke-dashoffset:0}
  #campSaveFb.out{animation:csfbFade .44s ease forwards}
  @keyframes csfbFade{to{opacity:0}}
}`;

  var FB_HOLD_MS = 2200;   // 항목 표시(시안 C) 기준 — 목록을 읽을 시간
  var FB_OUT_MS  = 440;
  var _fbTimers  = [];

  function fbEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  /* 공고 제목은 매우 길 수 있다(실측 60자+) — 카드가 화면을 덮지 않게 줄인다 */
  function fbClip(s, n) {
    s = String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }
  function injectFbCss() {
    if (document.getElementById('camp-save-fb-css')) return;
    var st = document.createElement('style');
    st.id = 'camp-save-fb-css';
    st.textContent = FB_CSS;
    document.head.appendChild(st);
  }

  /**
   * 저장 성공 안내(모달이 닫힌 뒤 화면 가운데).
   * @param {{title?:string, changes?:string[], mode?:'edit'|'create'}} opts
   *   changes = 바뀐 항목 이름들. **비어 있으면 목록을 그리지 않는다** —
   *   비교하지 못한 필드가 있을 수 있어 "바뀐 내용 없음"이라고 단정하지 않는다.
   */
  function campSaveFeedback(opts) {
    opts = opts || {};
    injectFbCss();
    if (!document.body) return;

    _fbTimers.forEach(clearTimeout); _fbTimers = [];
    var old = document.getElementById('campSaveFb');
    if (old) old.remove();

    var isCreate = opts.mode === 'create';
    var title = fbClip(opts.title, 22);
    var msg = title
      ? '「' + fbEsc(title) + '」 공고' + (isCreate ? '가 발행되었습니다' : ' 수정이 반영되었습니다')
      : (isCreate ? '공고가 발행되었습니다' : '공고 수정이 반영되었습니다');

    var changes = (Array.isArray(opts.changes) ? opts.changes : []).filter(Boolean);
    var body = '';
    if (changes.length) {
      body = '<div class="csfb-list">';
      changes.slice(0, 3).forEach(function (c) {
        body += '<div class="csfb-li"><i></i>' + fbEsc(c) + '</div>';
      });
      body += '</div>';
      if (changes.length > 3) body += '<div class="csfb-more">외 ' + (changes.length - 3) + '건</div>';
    } else {
      body = '<div class="csfb-sub">목록에 바로 반영했어요</div>';
    }

    var box = document.createElement('div');
    box.id = 'campSaveFb';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    box.innerHTML =
      '<div class="csfb-box">' +
        '<svg class="csfb-ring" viewBox="0 0 56 56" aria-hidden="true">' +
          '<circle class="bg" cx="28" cy="28" r="24"></circle>' +
          '<circle class="fg" cx="28" cy="28" r="24"></circle>' +
          '<path d="M17.5 28.8 L24.6 35.6 L38.5 21.2"></path>' +
        '</svg>' +
        '<div class="csfb-msg">' + msg + '</div>' +
        body +
      '</div>';
    document.body.appendChild(box);

    _fbTimers.push(setTimeout(function () {
      box.classList.add('out');
      _fbTimers.push(setTimeout(function () { if (box.parentNode) box.remove(); }, FB_OUT_MS));
    }, FB_HOLD_MS));
  }

  /** 차단 줄을 붙일 자리 — **눈에 보이는** 푸터를 고른다.
   *  ★★ 이 모달에는 `.modal-footer` 가 둘이다(편집기 안쪽 인라인 푸터 + 아래 고정 푸터).
   *     인라인 쪽은 `.rf-compact-main .footer{display:none}` 로 숨겨져 있어서, 종전처럼
   *     `querySelector`(첫 번째)에 붙이면 **차단 사유가 0×0 으로 화면에 전혀 안 나온다** —
   *     "저장을 눌렀는데 아무 일도 안 일어난다"(무신호)의 정체였다. 실브라우저로 실측 확인. */
  function _blockHost() {
    var foots = Array.prototype.slice.call(document.querySelectorAll('#recruitModal .modal-footer'));
    for (var i = foots.length - 1; i >= 0; i--) {
      if (foots[i].offsetParent !== null || foots[i].getClientRects().length) return foots[i];
    }
    // 전부 숨어 있으면(레이아웃 변형) 모달 상자 자체에 붙인다 — 사유를 잃는 것보다 낫다
    return foots.length ? foots[foots.length - 1]
      : (document.querySelector('#recruitModal .modal-box') || null);
  }

  /* 모달 안 차단·실패 줄. onGo 가 있으면 [점검 항목 보기 ↑] 버튼이 붙는다. */
  function recruitSaveBlock(text, onGo) {
    var foot = _blockHost();
    if (!foot) return false;
    recruitSaveBlockClear();
    var bar = document.createElement('div');
    bar.className = 'rf-blockbar';
    bar.setAttribute('role', 'alert');
    bar.innerHTML = '<span aria-hidden="true">⚠</span><span>' + fbEsc(text) + '</span>' +
      (typeof onGo === 'function' ? '<button type="button" class="rf-bb-go">점검 항목 보기 ↑</button>' : '');
    foot.appendChild(bar);
    if (typeof onGo === 'function') {
      var go = bar.querySelector('.rf-bb-go');
      if (go) go.addEventListener('click', onGo);
    }
    // 흔들림 1회 — "눌렀는데 아무 일도 없다"를 없애는 즉각 신호
    foot.classList.remove('rf-shake');
    void foot.offsetWidth;
    foot.classList.add('rf-shake');
    setTimeout(function () { foot.classList.remove('rf-shake'); }, 420);
    try { bar.scrollIntoView({ block: 'nearest' }); } catch (_) {}
    return true;
  }
  function recruitSaveBlockClear() {
    Array.prototype.forEach.call(document.querySelectorAll('#recruitModal .rf-blockbar'),
      function (el) { el.remove(); });
  }

  window.campSaveFeedback      = campSaveFeedback;
  window.recruitSaveBlock      = recruitSaveBlock;
  window.recruitSaveBlockClear = recruitSaveBlockClear;

  function refreshLinkedReferences() {
    ['rf_linked_campaign', 'rf_linked_tab'].forEach(function (id) {
      var select = document.getElementById(id);
      var reference = document.getElementById(id + '_reference');
      if (!select || !reference) return;
      var option = select.options[select.selectedIndex];
      reference.textContent = option && option.value ? option.textContent : '작업오더에서 연결되면 자동 표시됩니다.';
    });
  }

  function bindStaticCompactControls() {
    var delivery = document.getElementById('rf_delivery_type');
    var group = document.getElementById('rf_delivery_toggle');
    if (delivery && group && !group.dataset.bound) {
      group.dataset.bound = '1';
      group.addEventListener('click', function (event) {
        var button = event.target.closest('[data-rf-delivery]');
        if (!button) return;
        delivery.value = button.getAttribute('data-rf-delivery');
        delivery.dispatchEvent(new Event('change', { bubbles: true }));
      });
      delivery.addEventListener('change', syncDeliveryButtons);
      delivery.addEventListener('change', rfSyncDeliveryDetail);
    }
    syncDeliveryButtons();
    rfSyncDeliveryDetail();
    refreshLinkedReferences();
  }

  /**
   * 회수·혼합 부속 행(135) — 배송유형이 그 기본형일 때만 펼친다.
   * ★ 합계 = 총 건수 상태를 화면이 말한다 — 서버가 400 으로 막기 전에 고칠 칸을 알려 준다
   *   (리뷰 혼합·인트라넷 리뷰오더와 같은 규율).
   * ★ 총 건수는 진행상품 표가 파생하는 hidden(rf_recruit_total) 이 진실원본이다.
   */
  function rfSyncDeliveryDetail() {
    var delivery = document.getElementById('rf_delivery_type');
    var base = delivery ? String(delivery.value || '').trim() : '';
    var mixRow = document.getElementById('rf_delivery_mix_row');
    var feeRow = document.getElementById('rf_delivery_fee_row');
    var recallRow = document.getElementById('rf_recall_row');
    if (mixRow) mixRow.hidden = base !== '혼합';
    if (feeRow) feeRow.hidden = base !== '혼합';
    if (recallRow) recallRow.hidden = base !== '회수';
    var state = document.getElementById('rf_delivery_mix_state');
    if (!state) return;
    if (base !== '혼합') { state.textContent = ''; state.className = 'rf-dvmix-state'; return; }
    var num = function (id) { var el = document.getElementById(id); return Math.max(0, Number(el && el.value) || 0); };
    var sum = num('rf_delivery_real_count') + num('rf_delivery_empty_count');
    var totalEl = document.getElementById('rf_recruit_total');
    var total = Math.max(0, Number(totalEl && totalEl.value) || 0);
    if (!total) { state.textContent = '총 건수를 먼저 정해주세요.'; state.className = 'rf-dvmix-state bad'; return; }
    var ok = sum === total;
    state.textContent = '합계 ' + sum + '건 / 총 건수 ' + total + '건' + (ok ? '' : ' — 일치시켜 주세요.');
    state.className = 'rf-dvmix-state ' + (ok ? 'ok' : 'bad');
    var feeState = document.getElementById('rf_delivery_fee_state');
    if (feeState) {
      var realFee = num('rf_delivery_real_review_fee');
      var emptyFee = num('rf_delivery_empty_review_fee');
      // 빈 칸은 0원이 아니다 — 0원도 입력해야 저장된다(별표 필수 · 서버도 같은 규칙으로 막는다). 빈 칸을 「0원」 으로 보여 주면 입력한 줄로 오해한다.
      var blank = function (id) { var el = document.getElementById(id); return !el || String(el.value).trim() === ''; };
      if (blank('rf_delivery_real_review_fee') || blank('rf_delivery_empty_review_fee')) {
        feeState.textContent = '실배송·빈박스 리뷰비를 각각 입력해 주세요(0원이면 0 입력).';
        feeState.className = 'rf-dvmix-state bad';
      } else {
        feeState.textContent = '실배송 ' + realFee.toLocaleString() + '원 · 빈박스 ' + emptyFee.toLocaleString() + '원 — 입금관리 행별 적용';
        feeState.className = 'rf-dvmix-state ' + (ok ? 'ok' : 'bad');
      }
    }
  }

  function syncDeliveryButtons() {
    var delivery = document.getElementById('rf_delivery_type');
    var group = document.getElementById('rf_delivery_toggle');
    if (!delivery || !group) return;
    Array.prototype.forEach.call(group.querySelectorAll('[data-rf-delivery]'), function (button) {
      button.classList.toggle('on', button.getAttribute('data-rf-delivery') === delivery.value);
    });
  }

  var rfStartCalendarMonth = null;
  function rfDateParts(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
    return m ? { year: +m[1], month: +m[2] - 1, day: +m[3] } : null;
  }
  function rfDateValue(year, month, day) {
    return String(year) + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
  }
  function rfSyncStartDateControl() {
    var input = document.getElementById('rf_start_date');
    var text = document.getElementById('rf_start_date_text');
    var day = document.getElementById('rf_start_day');
    var p = rfDateParts(input && input.value);
    if (!text || !day) return;
    if (!p) { text.textContent = '날짜 선택'; day.textContent = '날짜 변경'; return; }
    text.textContent = String(p.year) + '. ' + String(p.month + 1).padStart(2, '0') + '. ' + String(p.day).padStart(2, '0') + '.';
    var days = ['일', '월', '화', '수', '목', '금', '토'];
    day.textContent = '(' + days[new Date(Date.UTC(p.year, p.month, p.day)).getUTCDay()] + ')';
  }
  function rfRenderStartDateCalendar() {
    var calendar = document.getElementById('rf_start_calendar');
    var input = document.getElementById('rf_start_date');
    if (!calendar || !input) return;
    var picked = rfDateParts(input.value);
    var now = new Date();
    if (!rfStartCalendarMonth) rfStartCalendarMonth = picked ? { year: picked.year, month: picked.month } : { year: now.getFullYear(), month: now.getMonth() };
    var year = rfStartCalendarMonth.year, month = rfStartCalendarMonth.month;
    var first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    var last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    var html = '<div class="rf-cal-head"><button type="button" data-cal-move="-1" aria-label="이전 달">‹</button><strong>' + year + '년 ' + (month + 1) + '월</strong><button type="button" data-cal-move="1" aria-label="다음 달">›</button></div><div class="rf-cal-grid">';
    ['일','월','화','수','목','금','토'].forEach(function (name) { html += '<span class="rf-cal-weekday">' + name + '</span>'; });
    for (var blank = 0; blank < first; blank++) html += '<span></span>';
    for (var date = 1; date <= last; date++) { var value = rfDateValue(year, month, date); html += '<button type="button" class="rf-cal-day' + (input.value === value ? ' is-selected' : '') + '" data-cal-date="' + value + '">' + date + '</button>'; }
    calendar.innerHTML = html + '</div>';
    calendar.querySelectorAll('[data-cal-move]').forEach(function (button) { button.addEventListener('click', function () { var next = new Date(Date.UTC(year, month + Number(button.dataset.calMove), 1)); rfStartCalendarMonth = { year: next.getUTCFullYear(), month: next.getUTCMonth() }; rfRenderStartDateCalendar(); }); });
    calendar.querySelectorAll('[data-cal-date]').forEach(function (button) { button.addEventListener('click', function () { input.value = button.dataset.calDate; onRecruitDatesChange(); rfCloseStartDateCalendar(); }); });
  }
  function rfCloseStartDateCalendar() {
    var calendar = document.getElementById('rf_start_calendar');
    var trigger = document.getElementById('rf_start_date_trigger');
    var rowForm = document.getElementById('rf_start_date_control')?.closest('.row-form');
    if (calendar) calendar.hidden = true;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (rowForm) rowForm.classList.remove('calendar-open');
  }
  function rfToggleStartDateCalendar(event) {
    event?.preventDefault(); event?.stopPropagation();
    var calendar = document.getElementById('rf_start_calendar');
    var trigger = document.getElementById('rf_start_date_trigger');
    var rowForm = document.getElementById('rf_start_date_control')?.closest('.row-form');
    if (!calendar || !trigger) return;
    if (!calendar.hidden) { rfCloseStartDateCalendar(); return; }
    rfStartCalendarMonth = null;
    rfRenderStartDateCalendar();
    calendar.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    if (rowForm) rowForm.classList.add('calendar-open');
  }

  function syncStatusButtons() {
    var select = document.getElementById('rf_status');
    if (!select) return;
    Array.prototype.forEach.call(document.querySelectorAll('#rf_status_buttons [data-rf-status]'), function (button) {
      button.classList.toggle('on', button.getAttribute('data-rf-status') === select.value);
    });
  }

  function setStatus(value) {
    var select = document.getElementById('rf_status');
    if (!select) return;
    select.value = value;
    syncStatusButtons();
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function normalizeShellLayout() {
    var modal = document.getElementById('recruitModal');
    var box = modal && modal.querySelector('.modal-box.rf-box');
    var split = box && box.querySelector('.rf-split');
    var main = split && split.querySelector('.rf-main.rf-compact-main');
    var editor = main && main.querySelector('.editor');
    if (!modal || !box || !split || !editor) return;

    var side = modal.querySelector('.rf-side');
    if (side && side.parentElement !== split) split.appendChild(side);

    var compactFooter = split.querySelector('footer.modal-footer');
    if (compactFooter && compactFooter.parentElement !== editor) editor.appendChild(compactFooter);

    var legacyFooter = null;
    Array.prototype.forEach.call(modal.children, function (child) {
      if (!legacyFooter && child.classList && child.classList.contains('modal-footer')) legacyFooter = child;
    });
    if (legacyFooter && legacyFooter.parentElement !== box) box.appendChild(legacyFooter);
  }

  function mount(id) {
    injectCss();
    var host = document.getElementById(id || 'recruitModalMount');
    if (!host) {
      // 마운트 지점이 없으면 **body 직속**으로 만든다 — 스크롤 컨테이너(.ovwrap 등)
      // 안에 두면 화면 흐름에 섞여 보이거나 조상 transform 에 갇힌다.
      if (!document.body) return false;    // <head> 에서 로드된 경우 — DOM 준비 후 재시도
      host = document.createElement('div');
      host.id = 'recruitModalMount';
      document.body.appendChild(host);
    }
    if (!document.getElementById('recruitModal')) host.innerHTML = HTML;   // 멱등
    normalizeShellLayout();
    injectIconFallback();
    bindStaticCompactControls();
    applyLayout();
    syncStatusButtons();
    bindLive();
    return true;
  }

  window.RecruitModal = {
    mount: mount,
    html: HTML,
    refreshRail: renderRail,
    marks: updateRailMarks,
    applyLayout: applyLayout,
    refreshStaticControls: bindStaticCompactControls,
    refreshLinkedReferences: refreshLinkedReferences,
    syncStatusButtons: syncStatusButtons,
    setStatus: setStatus,
    syncStartDateControl: rfSyncStartDateControl,
    closeStartDateCalendar: rfCloseStartDateCalendar,
  };
  window.rfToggleStartDateCalendar = rfToggleStartDateCalendar;
  // 스크립트가 마운트 지점 뒤에 로드되면 즉시, 아니면 DOM 준비 후
  if (!mount()) document.addEventListener('DOMContentLoaded', function () { mount(); });
})();
