/* account-block.js — 계좌 차단(결정 523 · 사용자 확정 2026-12-23)
   등록리뷰어DB(검색 결과 위 계좌 묶음 · 「차단 계좌」 목록) · 홈/입금관리 「오늘 확인할 것」 · 입금관리 보류 줄이 같은 창을 쓴다.
   ★ 판정은 전부 서버(accountBlock.service) — 화면은 보여주기만 한다. ★ onclick 에는 배열 번호만 넘긴다(이름·작업명은 외부 문자열).
   ★ workdesk 의 api·esc·toast·STATE 를 **부를 때** 쓴다(이 파일은 본문 스크립트보다 먼저 읽힌다). */
const _abD = s => String(s || '').replace(/\D/g, '');
const _abDay = iso => { if (!iso) return ''; const p = new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString(); return p.slice(2, 10).replace(/-/g, '.'); };
const _abTime = iso => { if (!iso) return ''; const p = new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString(); return p.slice(2, 10).replace(/-/g, '.') + ' ' + p.slice(11, 16); };
const _abNew = iso => { if (!iso || Date.now() - new Date(iso).getTime() > 60 * 86400e3) return ''; return `<span class="ab-new">${Number(_abDay(iso).slice(3, 5))}월 가입</span>`; };
const _abRow = (k, v) => `<div class="ab-r"><span class="k">${k}</span><span class="v">${v}</span></div>`;
const _abAdmin = () => STATE.role === 'admin' || STATE.role === 'master';
async function _abApi(path, body) {
  try { return await api('/api/trackb/account-blocks' + path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined); }
  catch (_) { return { ok: false, error: '연결이 끊겼습니다. 잠시 후 다시 시도해 주세요.' }; }
}

/* ── 창 틀 ── */
function _abClose() {
  const o = document.getElementById('abOv'); if (!o) return;
  const v = window.visualViewport;
  if (v && o._fit) { v.removeEventListener('resize', o._fit); v.removeEventListener('scroll', o._fit); }
  o.remove();
}
function _abSheet({ title, body, foot, wide }) {
  _abClose();
  const o = document.createElement('div'); o.id = 'abOv'; o.className = 'ab-ov';
  o.innerHTML = `<div class="ab-sh${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="ab-hd"><h3>${esc(title)}</h3><button type="button" class="ab-x" aria-label="닫기" onclick="_ovTryClose(document.getElementById('abOv'))"><svg viewBox="0 0 12 12" width="10" height="10"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div><div class="ab-bd">${body}</div><div class="ab-ft">${foot}</div></div>`;
  document.body.appendChild(o);
  _ovCloseRule(o, _abClose);
  _abFitKeyboard(o);
  return o;
}
/* 휴대폰 키보드가 올라오면 창을 실제로 보이는 영역에 맞추고, 쓰는 칸을 그 안으로 데려온다 */
function _abFitKeyboard(o) {
  const v = window.visualViewport; if (!v) return;
  const full = document.documentElement.clientHeight;
  o._fit = () => {
    const sh = o.firstElementChild;
    // 40 = 안드로이드 자동완성 줄(48px)도 단추를 가린다 · 두 손가락 확대는 키보드가 아니다
    if (window.innerWidth > 720 || v.scale > 1.05 || full - v.height < 40) { o.style.cssText = ''; sh.style.maxHeight = ''; return; }
    o.style.cssText = `top:${v.offsetTop}px;bottom:auto;height:${v.height}px`;
    sh.style.maxHeight = (v.height - 8) + 'px';
    const f = document.activeElement, b = o.querySelector('.ab-bd');
    if (f && f.classList.contains('ab-in') && b.contains(f)) {
      const r = f.getBoundingClientRect(), q = b.getBoundingClientRect();
      if (r.top < q.top + 28 || r.bottom > q.bottom - 8) b.scrollTop += r.top - q.top - 34;
    }
  };
  v.addEventListener('resize', o._fit); v.addEventListener('scroll', o._fit);
}

/* ── 계좌 창: 차단 등록 · 차단된 계좌 보기 ── */
async function _abOpen(account) {
  const r = await _abApi('/one?account=' + _abD(account));
  if (!r || !r.ok) return toastErr((r && r.error) || '계좌 정보를 불러오지 못했습니다.');
  const it = r.item, b = it.block; STATE.abIt = it;
  const rows = it.users.map((x, i) => `<tr><td><b>${esc(x.name)}</b>${_abNew(x.registeredAt)}</td><td class="c"><input type="checkbox" data-abu="${i}" ${b && b.allow.includes(x.id) ? 'checked' : ''} aria-label="${esc(x.name)} 계속 참여 허용"></td><td class="n">${esc(_fmtPhone(x.phone))}</td><td>${x.where.map(esc).join(', ')}</td><td class="n">${_abDay(x.lastAt)}</td><td>${x.black ? '<span class="ab-bad">블랙리스트</span>' : '참여가능'}</td></tr>`).join('');
  const body = `<div class="ab-acct"><span>${esc(it.bank)}</span><b>${esc(it.account)}</b>${b ? `<em>${_abDay(b.at)} ${esc(b.by)} 차단</em>` : ''}</div>
    <div class="ab-cap">이 계좌를 쓰는 사람 ${it.users.length}명</div>
    <div class="ab-g ab-tw"><table class="ab-t"><thead><tr><th>이름</th><th class="c">계속 참여 허용</th><th>연락처</th><th>계좌를 쓴 곳</th><th>최근 참여</th><th>참여설정</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="ab-note">${b ? '허용하지 않은 사람은' : '차단하면 위 사람 모두'} 새 공고에 참여할 수 없습니다. 가족처럼 계속 참여하게 할 사람만 허용을 켜세요.</div>
    <label class="ab-cap" for="abReason">차단 사유</label>
    <input id="abReason" class="ab-in" maxlength="100" autocomplete="off" placeholder="예) 업무시간 중 반복 연락" value="${esc(b ? b.reason : '')}">
    <div class="ab-cap">차단하면</div>
    <div class="ab-g">${_abRow('공고 참여 신청', '「모집 종료」로 보입니다 · 차단 사실은 안 보임')}${_abRow('이 계좌로 구매 제출', '접수는 되고 입금만 보류 · 담당자에게 알림')}${b ? _abRow('지금 보류 중', it.held ? `입금 ${it.held}건` : '없음') : _abRow('이미 접수된 주문', '그대로 입금됩니다')}</div>
    ${b && it.held ? `<div class="ab-note warn">차단을 해제하면 보류 중인 ${it.held}건도 다시 입금 대상이 됩니다.</div>` : ''}`;
  const foot = `${b ? '<button type="button" class="ab-b del" onclick="_abRelease(this)">차단 해제</button>' : ''}<span class="sp"></span><button type="button" class="ab-b" onclick="_abClose()">취소</button><button type="button" class="ab-b pri" id="abGo" onclick="_abSave(this)">${b ? '저장' : '계좌 차단'}</button>`;
  const o = _abSheet({ title: b ? '차단된 계좌' : '계좌 차단', body, foot, wide: true });
  const go = o.querySelector('#abGo'), inp = o.querySelector('#abReason'), sync = () => { go.disabled = !inp.value.trim(); };
  inp.addEventListener('input', sync); sync();
  if (!b && window.innerWidth > 720) setTimeout(() => inp.focus(), 0);
}
async function _abSave(btn) {
  const it = STATE.abIt, o = document.getElementById('abOv'); if (!it || !o) return;
  const allow = [...o.querySelectorAll('[data-abu]:checked')].map(c => it.users[+c.dataset.abu].id);
  btn.disabled = true;
  const r = await _abApi('', { account: it.account, reason: o.querySelector('#abReason').value, allow });
  btn.disabled = false;
  if (!r || !r.ok) return toastErr((r && r.error) || '저장하지 못했습니다.');
  _abClose();
  toast(it.block ? '저장했습니다' : `계좌를 차단했습니다 · ${it.users.length - allow.length}명 참여 제한`, 2600);
  _abRefresh();
}
async function _abRelease(btn) {
  const it = STATE.abIt; if (!it) return;
  btn.disabled = true;
  const r = await _abApi('/release', { account: it.account });
  btn.disabled = false;
  if (!r || !r.ok) return toastErr((r && r.error) || '해제하지 못했습니다.');
  _abClose();
  toast('차단을 해제했습니다' + (r.released ? ` · 보류 ${r.released}건이 다시 입금 대상이 됐습니다` : ''), 2600);
  _abRefresh();
}
function _abRefresh() {
  if (document.getElementById('rvbody')) { if (STATE.rvIm !== 'acct') _abCount(); _loadReviewers({ preserveSearchInput: true }); }
  if (document.getElementById('pmbody')) _pmLoad(true);
  _abLoadHolds();
}

/* ── 등록리뷰어DB ── */
async function _abCount() {
  const r = await _abApi('');
  STATE.abList = r && r.ok ? r.items : null;      // 못 읽음 = null(0 으로 꾸미지 않는다)
  if (typeof _rvImRefreshChips === 'function') _rvImRefreshChips();
  return r;
}
const _abCountText = () => Array.isArray(STATE.abList) ? STATE.abList.length : '…';
/** 검색어의 계좌 묶음 — 목록과 따로 불러와 목록을 늦추지 않는다 */
async function _abLookup() {
  const q = String(STATE.rvq || '').trim();
  if (STATE.abHitQ !== q) { STATE.abHits = null; STATE.abHitQ = q; }
  if (q.length < 2) return;
  const r = await _abApi('/lookup?q=' + encodeURIComponent(q));
  if (q !== String(STATE.rvq || '').trim() || STATE.rvIm) return;
  STATE.abHits = r && r.ok ? r : { failed: true };
  const m = document.getElementById('abPanel'); if (m) m.innerHTML = _abPanel();
}
function _abPanel() {
  const h = STATE.abHits; if (!h || STATE.abHitQ !== String(STATE.rvq || '').trim()) return '';
  if (h.failed) return '<div class="ab-pn"><div class="ab-pnh">검색 결과의 계좌를 불러오지 못했습니다. 새로고침해 주세요.</div></div>';
  if (!h.total) return '';
  if (!h.items.length) return `<div class="ab-pn"><div class="ab-pnh">검색 결과의 계좌 ${h.total}개 · 이름이나 번호를 더 입력하면 여기서 계좌를 차단할 수 있습니다</div></div>`;
  return `<div class="ab-pn"><div class="ab-pnh">검색 결과의 계좌 ${h.total}개</div>${h.items.map(x => `<div class="ab-pr"><span class="a">${esc(x.bank)} <b>${esc(x.account)}</b></span><span class="u">${x.users.length}명 사용 · ${x.users.map(p => esc(p.name) + (p.black ? ' <i>블랙리스트</i>' : '')).join(', ')}</span>${x.block ? `<span class="ab-bad">차단됨 · ${_abDay(x.block.at)}</span><button type="button" class="ab-b" onclick="_abOpen('${_abD(x.account)}')">열기</button>` : `<button type="button" class="ab-b pri" onclick="_abOpen('${_abD(x.account)}')">계좌 차단</button>`}</div>`).join('')}</div>`;
}
async function _abListView() {
  const b = document.getElementById('rvbody'); if (!b) return;
  const seq = STATE.abSeq = (STATE.abSeq || 0) + 1;
  if (!Array.isArray(STATE.abList)) b.innerHTML = '<div class="empty">불러오는 중…</div>';
  const r = await _abCount();
  if (seq !== STATE.abSeq || STATE.rvIm !== 'acct') return;
  if (!r || !r.ok) { b.innerHTML = '<div class="empty">차단 계좌를 불러오지 못했습니다. <button class="rvimlink" type="button" onclick="_abListView()">다시 시도</button></div>'; return; }
  const q = String(STATE.rvq || '').trim(), d = _abD(q), none = '<span style="color:var(--muted)">없음</span>';
  const l = r.items.filter(x => !q || (d.length >= 4 && x.account.includes(d)) || x.users.some(u => u.name.includes(q)));
  const t = document.getElementById('rvTotal'), g = document.getElementById('rvRange');
  if (t) t.textContent = '차단 계좌 ' + l.length + '개'; if (g) g.hidden = true;
  if (!l.length) { b.innerHTML = `<div class="empty">${q ? '검색 결과가 없습니다.' : '차단한 계좌가 없습니다.'}</div>`; return; }
  b.innerHTML = `<div class="lgwrap"><table class="lgtable ab-list"><thead><tr><th>은행</th><th>계좌번호</th><th>쓰는 사람</th><th>계속 참여 허용</th><th>차단 사유</th><th>입금 보류</th><th>등록</th><th></th></tr></thead><tbody>${l.map(x => { const al = x.users.filter(u => x.block.allow.includes(u.id)); return `<tr><td>${esc(x.bank)}</td><td class="c-num"><b>${esc(x.account)}</b></td><td>${x.users.map(u => esc(u.name)).join(', ')}</td><td>${al.length ? al.map(u => esc(u.name)).join(', ') : none}</td><td>${esc(x.block.reason)}</td><td>${x.held ? `<span class="ab-bad">${x.held}건</span>` : none}</td><td class="c-num" style="color:var(--muted)">${_abDay(x.block.at)} ${esc(x.block.by)}</td><td style="text-align:right"><button type="button" class="ab-b" onclick="_abOpen('${_abD(x.account)}')">열기</button></td></tr>`; }).join('')}</tbody></table></div>`;
}

/* ── 입금 보류 확인(홈 알림 · 입금관리 같은 창) ── */
async function _abLoadHolds() {
  if (!_abAdmin()) return;
  const r = await _abApi('/holds');
  STATE.abHoldErr = !(r && r.ok);
  if (r && r.ok) STATE.abHolds = r.items;
  if (typeof _tckPaint === 'function') _tckPaint();
}
const _abOpenHolds = () => (STATE.abHolds || []).filter(h => h.decision !== 'keep' && (!STATE.tckMgr || h.manager === STATE.tckMgr));
function _abHoldCards() {
  return (STATE.abHoldErr ? '<div class="tck-empty">차단 계좌 알림을 불러오지 못했습니다 — 새로고침해 주세요.</div>' : '') + _abOpenHolds().map(h => `<div class="tck-card tck-red"><div class="tck-ch"><b>차단 계좌로 구매 제출 · ${h.payer === 'advertiser' ? '업체가 입금하는 작업' : '입금 보류'}</b>${h.manager ? `<span class="tck-sub">담당 ${esc(h.manager)}</span>` : ''}</div><div class="tck-line"><span class="tck-tx">${esc(h.name)} · ${esc(h.work)} · ${_abTime(h.submittedAt)}</span><button type="button" class="btn sm" onclick="_abHold(${STATE.abHolds.indexOf(h)})">확인하기</button></div></div>`).join('');
}
function _abHold(i) { const h = (STATE.abHolds || [])[i]; if (h) _abHoldSheet({ ...h, goods: h.price }); }
function _abPayHold(it) {
  const h = it.accountBlock || {};
  _abHoldSheet({ ...h, name: it.reviewerName, phone: '', work: it.tabLabel || it.tabName, bank: it.bankName, account: it.bankAccount, holder: it.accountHolder, goods: it.productPrice, fee: it.reviewFee, amount: it.amount });
}
function _abHoldSheet(h) {
  STATE.abHoldNow = h;
  const won = n => (Number(n) || 0).toLocaleString() + '원', adv = h.payer === 'advertiser';
  _abSheet({ title: adv ? '차단 계좌로 구매 제출' : '입금 보류 확인',
    body: `<div class="ab-lead">차단된 계좌로 구매양식이 접수됐습니다. 리뷰어에게는 정상 접수로 보입니다.</div>
   <div class="ab-g">${_abRow('리뷰어', `${esc(h.name)}${h.phone ? ` <span class="n">${esc(_fmtPhone(h.phone))}</span>` : ''}`)}${_abRow('작업', esc(h.work))}${h.submittedAt ? _abRow('구매 제출', `<span class="n">${_abTime(h.submittedAt)}</span>`) : ''}${_abRow('계좌', `${esc(h.bank)} <span class="n">${esc(h.account)}</span> ${esc(h.holder)}`)}</div>
   <div class="ab-g">${_abRow('상품비', won(h.goods))}${h.amount !== undefined ? `${_abRow('리뷰비', won(h.fee))}<div class="ab-r tot"><span class="k">이체금액</span><span class="v">${won(h.amount)}</span></div>` : ''}</div>
   <div class="ab-g">${_abRow('차단 사유', esc(h.reason))}${_abRow('차단한 사람', `${esc(h.by)} <span class="n">${_abDay(h.at)}</span>`)}</div>
   ${h.decision === 'keep' ? `<div class="ab-note">${_abDay(h.decidedAt)} ${esc(h.decidedBy)} 님이 계속 보류로 정했습니다.</div>` : ''}<div class="ab-note">${adv ? '이 작업은 업체가 직접 입금해서 우리가 보류할 수 없습니다. 막아야 하면 업체에 알려 주세요.' : h.targetKey ? '입금을 허용해도 계좌 차단은 그대로 유지됩니다.' : '이 줄은 한 건만 허용할 수 없습니다. 등록리뷰어DB의 「차단 계좌」에서 이 사람을 허용하거나 차단을 해제하면 입금됩니다.'}</div>`,
    foot: `<span class="sp"></span>${adv ? '<button type="button" class="ab-b pri" onclick="_abDecide(\'keep\',this)">확인했습니다</button>' : h.targetKey ? '<button type="button" class="ab-b" onclick="_abDecide(\'keep\',this)">계속 보류</button><button type="button" class="ab-b pri" onclick="_abDecide(\'allow\',this)">이번 건 입금 허용</button>' : '<button type="button" class="ab-b" onclick="_abClose()">닫기</button>'}` });
}
async function _abDecide(decision, btn) {
  const h = STATE.abHoldNow; if (!h) return;
  btn.disabled = true;
  const r = await _abApi('/decide', { blockId: h.blockId, targetKey: h.targetKey, decision });
  btn.disabled = false;
  if (!r || !r.ok) return toastErr((r && r.error) || '저장하지 못했습니다.');
  _abClose();
  toast(h.payer === 'advertiser' ? '확인했습니다' : decision === 'allow' ? '이번 건을 입금 대상에 넣었습니다' : '계속 보류합니다 · 입금관리에 남아 있습니다', 2600);
  if (document.getElementById('pmbody')) _pmLoad(true);
  _abLoadHolds();
}
