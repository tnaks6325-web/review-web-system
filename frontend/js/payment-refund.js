/* 중복입금 회수 요청 — 직원 창(결정 550).
 * 여는 곳: 작업표 입금 칸 우클릭 · 입금관리 [중복입금 회수] · 미확인 이체 [중복 입금 처리]
 * ★ 판정(같은 계좌인지 · 고를 수 있는지 · 문구)은 서버가 한다. 이 파일은 그리고 누르기만 한다.
 * ★ 받는 분을 확인하지 못한 이체는 직원이 확인 칸을 체크하기 전에는 문구도 링크도 만들지 않는다(완화 금지).
 * 화면 공용 함수(api · esc · toast · toastErr · _wdErr · _copyText · _ovCloseRule)는 workdesk.html 것을 쓴다. */
(function(){
  'use strict';
  const BASE='/api/trackb/payment/refund';
  const CSS=`
#rfdov{z-index:9300;--rl:rgba(0,0,0,.12);--rs:#5c5c61;padding:16px}
#rfdov .rfw{background:#fff;color:#1d1d1f;border-radius:12px;box-shadow:0 0 0 .5px rgba(0,0,0,.2),0 18px 48px rgba(0,0,0,.28);width:680px;max-width:100%;height:min(780px,calc(100vh - 32px));display:flex;flex-direction:column;overflow:hidden;font-size:13px;line-height:1.5;font-variant-numeric:tabular-nums;word-break:keep-all;overflow-wrap:anywhere}
#rfdov button,#rfdov input,#rfdov textarea{font:inherit;color:inherit}
#rfdov button{cursor:pointer}
#rfdov :is(button,input,textarea):focus-visible{outline:3px solid rgba(0,122,255,.4);outline-offset:1px}
#rfdov .rfh{display:flex;align-items:center;gap:12px;padding:14px 16px 10px}
#rfdov .rfh h1{font-size:17px;font-weight:700;flex:1;margin:0}
#rfdov .rfx{position:relative;width:24px;height:24px;border:0;border-radius:50%;background:#e8e8eb;display:grid;place-items:center;color:#55555a;padding:0}
#rfdov .rfx::after{content:"";position:absolute;inset:-8px}
#rfdov .rft{padding:0 16px 12px}
#rfdov .rfs{display:inline-flex;background:#e3e3e7;border-radius:7px;padding:2px}
#rfdov .rfs button{border:0;background:none;border-radius:5px;height:24px;padding:0 12px;font-size:12px;white-space:nowrap}
#rfdov .rfs button[aria-pressed=true]{background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18);font-weight:600}
#rfdov .rfs button:disabled{color:var(--faint);cursor:default}
#rfdov .rfb{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;background:#f2f2f4;border-top:.5px solid var(--rl);padding:14px 16px 16px}
#rfdov .rfg{background:#fff;border-radius:8px;box-shadow:0 0 0 .5px var(--rl);margin-bottom:14px;overflow:hidden}
#rfdov .rfl{font-size:12px;font-weight:600;color:var(--rs);margin:0 2px 6px}
#rfdov .rfk{display:flex;gap:12px;min-height:32px;padding:6px 12px;align-items:center}
#rfdov .rfk+.rfk{border-top:.5px solid var(--rl)}
#rfdov .rfk>span:first-child{flex:0 0 92px;color:var(--rs)}
#rfdov .rfk>span:last-child{flex:1;min-width:0}
#rfdov .rfsc{overflow-x:auto}
#rfdov table{border-collapse:collapse;width:100%}
#rfdov th{font-size:12px;font-weight:400;color:var(--rs);background:#fafafb;height:31px;text-align:left;padding:0 10px;white-space:nowrap}
#rfdov td{height:36px;padding:0 10px;border-top:.5px solid var(--rl);white-space:nowrap}
#rfdov .r{text-align:right}
#rfdov .rfok{color:#1a7f37}#rfdov .rfwn{color:#8a5200}#rfdov .rfmu{color:var(--rs)}
#rfdov tr.rfdim td{color:var(--faint)}
#rfdov .rfmm{display:none}
#rfdov input[type=radio],#rfdov input[type=checkbox]{width:18px;height:18px;margin:0;accent-color:#007aff;vertical-align:middle;flex:none}
#rfdov .rfin{border:0;box-shadow:0 0 0 .5px rgba(0,0,0,.3);border-radius:6px;height:28px;padding:0 8px;background:#fff;max-width:100%}
#rfdov .rfc{display:flex;gap:10px;align-items:flex-start;background:#fff6e5;color:#6b4000;border-radius:8px;padding:10px 12px;margin-bottom:14px;cursor:pointer}
#rfdov .rfc.yes{background:#eef8f0;color:#165f2b}
#rfdov .rfc input{margin-top:1px}
#rfdov textarea{display:block;width:100%;border:0;padding:10px 12px;resize:none;line-height:1.55;background:#fff;border-radius:8px}
#rfdov .rff{display:flex;align-items:center;gap:8px;min-height:51px;padding:11px 16px;border-top:.5px solid var(--rl);background:#fff;flex:none}
#rfdov .rff p{flex:1;min-width:0;margin:0;color:var(--rs);font-size:12px}
#rfdov .rfbt{height:28px;border:0;border-radius:6px;padding:0 12px;background:#fff;box-shadow:0 0 0 .5px rgba(0,0,0,.24),0 1px 1px rgba(0,0,0,.08);white-space:nowrap;flex:none;min-width:96px;transition:background-color .12s,transform .12s}
#rfdov .rfbt.p{background:#0071e3;color:#fff;font-weight:600;box-shadow:none;min-width:138px}
#rfdov .rfbt:disabled{background:#ececef;color:#6b6b70;box-shadow:none;cursor:default}
#rfdov .rfbt:not(:disabled):active{transform:scale(.96)}
#rfdov .rfa{border:0;background:none;padding:0;min-height:24px;color:#0066cc}
#rfdov .rfd{display:inline-block;width:7px;height:7px;border-radius:50%;background:#8e8e93;margin-right:7px;vertical-align:1px}
#rfdov .rfd.sent{background:#007aff}#rfdov .rfd.returned{background:#2da44e}
#rfdov .rfe{padding:36px 16px;text-align:center;color:var(--rs)}
@media(hover:hover){#rfdov .rfbt:not(:disabled):not(.p):hover{background:#f5f5f7}#rfdov .rfbt.p:not(:disabled):hover{background:#0068d1}#rfdov .rfx:hover{background:#dcdce0}#rfdov .rfa:hover{text-decoration:underline;text-underline-offset:3px}}
@media(prefers-reduced-motion:reduce){#rfdov .rfbt{transition:none}#rfdov .rfbt:active{transform:none!important}}
@media(max-width:380px){#rfdov .rfpk th,#rfdov .rfpk td{padding-left:4px!important;padding-right:4px!important}}
@media(max-width:768px){#rfdov .rfpk th:last-child,#rfdov .rfpk td.rfmc{display:none}#rfdov .rfpk .rfmm{display:block;font-size:12px;color:var(--rs)}#rfdov .rfpk td{padding-top:5px;padding-bottom:5px}#rfdov .rfpk td:nth-child(5){white-space:normal;word-break:keep-all;overflow-wrap:anywhere}#rfdov{padding:8px}#rfdov .rfw{height:calc(100dvh - 16px)}#rfdov .rfs button{height:32px}#rfdov .rfx{width:32px;height:32px}#rfdov .rff{flex-wrap:wrap}#rfdov .rff p{flex:1 0 100%}#rfdov .rfbt{height:44px;flex:1 1 0;min-width:0!important;font-size:15px}#rfdov td{height:44px;padding:0 6px}#rfdov th{padding:0 6px}#rfdov .rfin,#rfdov textarea{font-size:16px}#rfdov .rfin{height:40px}#rfdov .rfa{min-height:40px}}
`;
  const LABEL={ready:'요청 전',sent:'요청함',returned:'반환 확인',cancelled:'취소함'};
  let S=null, seq=0;

  const won=n=>Number(n||0).toLocaleString('ko-KR')+'원';
  const kst=iso=>{ const t=new Date(iso); return isNaN(t)?null:new Date(t.getTime()+9*3600000); };
  const two=n=>String(n).padStart(2,'0');
  function when(iso,short){ const d=kst(iso); if(!d) return '—'; const day=`${two(d.getUTCFullYear()%100)}.${two(d.getUTCMonth()+1)}.${two(d.getUTCDate())}`; return short?day:`${day}(${'일월화수목금토'[d.getUTCDay()]}) ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`; }
  function days(iso){ const a=kst(iso), b=kst(new Date().toISOString()); if(!a) return 0; const f=d=>Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()); return Math.max(0,Math.round((f(b)-f(a))/86400000)); }
  const acct=(b,t)=>t?`${esc(b||'')} 끝 ${esc(t)}`:'—';
  const kv=(k,v)=>`<div class="rfk"><span>${k}</span><span>${v}</span></div>`;
  const $id=i=>document.getElementById(i);

  function open(state){
    if(!$id('rfdcss')){ const st=document.createElement('style'); st.id='rfdcss'; st.textContent=CSS; document.head.appendChild(st); }
    let ov=$id('rfdov');
    if(!ov){ ov=document.createElement('div'); ov.id='rfdov'; ov.className='modalov'; document.body.appendChild(ov); }
    _ovCloseRule(ov,close);
    S=Object.assign({tab:'req',who:null,look:null,req:null,cands:null,first:'',second:'',manual:null,sure:false,busy:false,err:'',list:null,filter:'open'},state);
    draw(); return ov;
  }
  function close(){ const ov=$id('rfdov'); if(ov) ov.remove(); S=null; seq++; }

  /* 요청 — 화면을 닫거나 다른 줄을 연 뒤 늦게 온 답은 버린다. */
  async function call(path,opts){ const mine=seq; let r=null; try{ r=await api(BASE+path,opts); }catch(_){ r=null; } return mine===seq&&S?{r}:null; }

  async function loadWho(who){
    seq++; Object.assign(S,{tab:'req',who,look:null,req:null,cands:null,bankKey:'',first:'',second:'',manual:null,sure:false,why:'',err:''}); draw();
    const q=who.participantId?'participantId='+encodeURIComponent(who.participantId):`sheetId=${encodeURIComponent(who.sheetId)}&tabName=${encodeURIComponent(who.tabName)}&${who.rowIndex!=null&&who.rowIndex!==''?'rowIndex='+encodeURIComponent(who.rowIndex):'name='+encodeURIComponent(who.name||'')}`;
    const x=await call('/lookup?'+q); if(!x) return;
    if(!x.r||!x.r.ok){ S.err=_wdErr(x.r,'입금 내역을 불러오지 못했습니다'); draw(); return; }
    S.look=x.r; if(x.r.choices){ draw(); return; }
    const live=(x.r.existing||[]).find(e=>e.status==='ready'||e.status==='sent');
    if(live&&!who.fresh){ await loadReq(live.id); return; }
    const g=x.r.suggested; S.first=g?g.firstKey:''; S.second=g?g.secondKey:'';
    if(!g){ const m=(x.r.transfers||[]).filter(t=>t.account==='match'&&t.selectable&&!t.needsConfirm); if(m.length===1) S.first=m[0].key; }
    draw();
  }
  async function loadReq(id){
    seq++; Object.assign(S,{tab:'req',err:'',req:null,cands:null,bankKey:''}); draw();
    const x=await call('/'+encodeURIComponent(id)); if(!x) return;
    if(!x.r||!x.r.ok){ S.err=_wdErr(x.r,'회수 요청을 불러오지 못했습니다'); draw(); return; }
    S.req=x.r.request; S.cands=x.r.returnCandidates||[]; draw();
  }
  async function loadList(){
    seq++; S.tab='list'; S.list=null; S.err=''; draw();
    const x=await call(''); if(!x) return;
    if(!x.r||!x.r.ok){ S.err=_wdErr(x.r,'회수 목록을 불러오지 못했습니다'); draw(); return; }
    S.list=x.r; draw();
  }

  /* ── 그리기 ── */
  function secondOf(){ if(S.manual) return {account:'unknown',at:S.manual.at?S.manual.at+':00+09:00':'',amount:firstOf()?firstOf().amount:0}; return ((S.look&&S.look.transfers)||[]).find(t=>t.key===S.second)||null; }
  function firstOf(){ return ((S.look&&S.look.transfers)||[]).find(t=>t.key===S.first)||null; }
  const ROW=n=>n!=null&&n!==''?`, ${esc(n)}번 줄`:'';
  function unsure(t){ return !!t&&(t.needsConfirm||t.account!=='match'); }
  function whyOf(t){ return t.confirmText||'이 이체의 받는 분이 기록에 없습니다.'; }
  const memoKey=v=>String(v||'').replace(/\s+/g,'');
  function backRows(f){ return f?((S.look&&S.look.returnRows)||[]).filter(x=>Number(x.amount)===Number(f.amount)&&new Date(x.at)>new Date(f.at)):[]; }
  // 두 이체를 함께 봐야 아는 이유(서버도 같은 규칙으로 다시 본다)
  function pairWhy(f,s){
    if(!f||!s||!s.at) return [];
    const out=[], mid=backRows(f).filter(x=>new Date(x.at)<new Date(s.at));
    if(mid.length) out.push(`<b>두 이체 사이에 같은 금액이 들어왔습니다</b><br>${mid.map(x=>when(x.at)).join(', ')}. 처음 이체가 되돌아와 다시 보낸 것이 아닌지 확인해 주세요`);
    const files=f.source==='file'&&s.source==='file';   // 결과 파일끼리는 빈칸도 값이다
    if((files||(memoKey(f.memo)&&memoKey(s.memo)))&&memoKey(f.memo)!==memoKey(s.memo)) out.push(`<b>통장 표시가 서로 다릅니다</b><br>처음 「${esc(f.memo||'없음')}」, 중복 「${esc(s.memo||'없음')}」. 다른 작업의 상품값이 아닌지 확인해 주세요`);
    const L=S.look, from=L.bankInFrom, to=L.bankSyncedAt;
    if(!from||new Date(f.at)<new Date(from)||!to||new Date(s.at)>new Date(to)) out.push(`<b>통장 기록이 없는 기간이 있습니다</b><br>${from&&to?`입금 기록은 ${when(from,1)}부터 ${when(to,1)}까지입니다. `:''}처음 이체가 되돌아왔거나 이미 돌려받았는지는 은행 앱에서만 알 수 있습니다`);
    return out;
  }
  function choiceHtml(){ return `<p class="rfl">같은 이름이 여러 줄입니다. 돌려받을 줄을 고르세요</p><div class="rfg">${S.look.choices.map(c=>`<div class="rfk"><span>${c.rowNo!=null?esc(c.rowNo)+'번 줄':'—'}</span><span><button class="rfa" data-a="pick" data-id="${esc(c.participantId)}" type="button"><b>${esc(c.name)}</b></button>${c.orderTail?` <span class="rfmu">주문번호 끝 ${esc(c.orderTail)}</span>`:''}${c.paidAt?` <span class="rfmu">입금 ${when(c.paidAt)}</span>`:''}</span></div>`).join('')}</div>`; }
  function pickHtml(){
    const L=S.look, p=L.person||{}, ts=L.transfers||[], f=firstOf(), s=secondOf();
    let h=`<div class="rfg">${kv('받는 분',`<b>${esc(p.name||'—')}</b>`)}${kv('작업',esc(p.workLabel||'—')+ROW(p.rowNo))}${kv('받는 계좌',acct(p.bankName,p.accountTail))}</div>`;
    h+=`<p class="rfl">두 번 나간 이체를 고르세요</p><div class="rfg rfsc rfpk"><table><thead><tr><th>처음</th><th>중복</th><th>입금 일시</th><th class="r">금액</th><th>받은 사람</th><th>통장 표시</th></tr></thead><tbody>`;
    h+=ts.length?ts.map(t=>{ const who=t.usedBy?`<span class="rfmu">다른 줄의 입금: ${esc(t.usedBy)}${ROW(t.usedByRowNo)}</span>`:!t.selectable?`<span class="rfmu">${esc(t.reason||'고를 수 없음')}</span>`:!unsure(t)?'<span class="rfok">계좌 일치</span>':'<span class="rfwn">확인 필요</span>';
      return `<tr class="${t.selectable?'':'rfdim'}"><td><input type="radio" name="rfdf" value="${esc(t.key)}" aria-label="처음 입금으로 고르기" ${t.key===S.first?'checked':''} ${t.selectable&&t.account==='match'?'':'disabled'}></td><td><input type="radio" name="rfds" value="${esc(t.key)}" aria-label="중복 입금으로 고르기" ${!S.manual&&t.key===S.second?'checked':''} ${t.selectable?'':'disabled'}></td><td>${when(t.at)}${t.memo?`<span class="rfmm">${esc(t.memo)}</span>`:''}</td><td class="r">${won(t.amount)}</td><td>${who}</td><td class="rfmc">${esc(t.memo||'')||'<span class="rfmu">기록 없음</span>'}</td></tr>`; }).join('')
      :'<tr><td colspan="6" class="rfmu">이 계좌로 나간 이체를 찾지 못했습니다</td></tr>';
    h+='</tbody></table></div>';
    if(L.hiddenCount) h+=`<p class="rfmu" style="margin:-6px 2px 12px">금액이 다른 이 계좌의 이체 ${Number(L.hiddenCount)}건은 뺐습니다</p>`;
    if(L.unreadableFiles) h+=`<p class="rfwn" style="margin:-6px 2px 12px">읽지 못한 이체 결과 파일이 ${Number(L.unreadableFiles)}개 있어 빠진 이체가 있을 수 있습니다</p>`;
    h+=S.manual?`<div class="rfg"><div class="rfk"><span>직접 적기</span><span><input class="rfin" type="datetime-local" id="rfdat" value="${esc(S.manual.at||'')}" aria-label="두 번째 이체 일시"> <button class="rfa" data-a="manualoff" type="button">목록에서 고르기</button></span></div></div>`
      :`<p style="margin:-4px 2px 14px"><button class="rfa" data-a="manual" type="button" ${f?'':'disabled'}>중복 이체가 목록에 없으면 직접 적기</button></p>`;
    return h+`<div id="rfdtail">${tailHtml()}</div>`;
  }
  // 고른 두 이체에 따라 바뀌는 아래쪽. 시각을 치는 동안에는 여기와 버튼만 다시 그린다(칸을 다시 그리면 자판 입력이 끊긴다)
  function tailHtml(){
    const p=S.look.person||{}, f=firstOf(), s=secondOf(); let h='';
    // 기록이 깨끗해도 직원이 확인해야 만들 수 있다(결정 550) — 이유는 무엇을 조심해 볼지 알려 주는 안내다
    const mine=[...[f,s].filter(t=>t&&t.at&&unsure(t)).map(t=>`<b>${when(t.at)} 이체</b><br>${esc(whyOf(t))}`),...pairWhy(f,s)], ask=mine.length||!S.why?mine:[esc(S.why)];
    if(f&&s&&s.at) h+=`<label class="rfc ${S.sure?'yes':''}"><input type="checkbox" id="rfdsure" ${S.sure?'checked':''}><span>${ask.length?ask.join('<br>')+'<br>':''}<b>은행 앱에서 확인했습니다</b><br>두 이체 모두 받는 분이 ${esc(p.name||'')}이고, 이 작업의 상품값이 두 번 나갔으며, 되돌아온 이체가 없습니다. 확인한 직원과 시각이 남습니다</span></label>`;
    const back=s&&s.at?backRows(f).filter(x=>new Date(x.at)>new Date(s.at)):[];
    if(back.length) h+=`<div class="rfc" style="cursor:default"><span><b>이미 돌려받았을 수 있습니다</b><br>같은 금액이 회사 통장에 들어온 기록: ${back.slice(0,3).map(x=>when(x.at)).join(', ')}. 은행 앱에서 보낸 분을 먼저 확인해 주세요</span></div>`;
    if(f&&s&&s.at) h+=`<div class="rfg">${kv('돌려받을 금액',`<b>${won(s.amount)}</b>`)}</div>`;
    return h;
  }
  function again(){ return S.who?'<button class="rfa" data-a="fresh" type="button" style="margin-left:16px">다른 이체로 새로 만들기</button>':''; }
  function reqHtml(){
    const r=S.req;
    let h=`<div class="rfg">${kv('받는 분',`<b>${esc(r.name)}</b>`)}${kv('작업',esc(r.workLabel||'—')+ROW(r.rowNo))}</div>
<p class="rfl">입금된 내역</p><div class="rfg rfsc"><table><thead><tr><th>구분</th><th>입금 일시</th><th class="r">금액</th><th>받은 사람</th><th>받은 계좌</th></tr></thead><tbody>
<tr><td>처음 입금</td><td>${when(r.first.at)}</td><td class="r">${won(r.first.amount)}</td><td class="rfok">계좌 일치</td><td>${acct(r.first.bankName||r.bankName,r.first.accountTail||r.accountTail)}</td></tr>
<tr><td><b>중복 입금</b></td><td><b>${when(r.second.at)}</b></td><td class="r"><b>${won(r.second.amount)}</b></td><td class="rfok"${r.recipientCheckedBy?` title="${esc(r.recipientCheckedBy)}, ${when(r.recipientCheckedAt)}"`:''}>${r.recipientCheck==='staff'?'직원 확인':'계좌 일치'}</td><td>${r.second.accountTail?acct(r.second.bankName||r.bankName,r.second.accountTail):'은행 앱에서 확인'}</td></tr></tbody></table></div>`;
    if(r.conflict) h+=`<div class="rfc" style="cursor:default"><span><b>이 이체가 다른 줄의 정상 입금으로 기록됐습니다</b><br>리뷰어가 돈을 보내지 않도록 링크를 닫았습니다. 어느 쪽이 맞는지 확인해 주세요. ${r.status==='returned'?'이미 돌려받은 돈이라, 정상 입금이 맞으면 리뷰어에게 다시 보내야 합니다':'중복이 아니면 이 요청을 취소해 주세요'}</span></div>`;
    if(r.status==='cancelled') return h+`<div class="rfg">${kv('취소',`${when(r.cancelledAt)} ${esc(r.cancelledBy||'')}`)}${kv('이유',esc(r.cancelReason||'—'))}</div>${again()}`;
    if(r.status==='returned') return h+`<div class="rfg">${kv('돌려받은 금액',`<b>${won(r.amount)}</b>`)}${kv('반환 확인',`${when(r.returnedAt)} ${esc(r.returnedBy||'')}`)}</div>${again()}`;
    if(r.status==='sent') h+=`<p class="rfl">통장에 들어온 같은 금액</p><div class="rfg">${(S.cands||[]).length?S.cands.map(c=>`<label class="rfk" style="cursor:pointer"><input type="radio" name="rfdc" value="${esc(c.key)}" ${S.bankKey===c.key?'checked':''}><span>${when(c.at)}, ${won(c.amount)}</span></label>`).join('')+'<div class="rfk"><span class="rfmu" style="flex:1">보낸 사람 이름은 은행 앱에서 확인해 주세요</span></div>':'<div class="rfk"><span class="rfmu" style="flex:1">아직 보이지 않습니다. 은행 앱에서 입금을 봤으면 바로 확인으로 기록해도 됩니다</span></div>'}</div>`;
    if(r.conflict) return h+`<button class="rfa" data-a="cancel" type="button">이 회수 요청 취소</button>${again()}`;   // 계좌가 적힌 문구를 다시 보내지 않게
    return h+`<p class="rfl">카톡 문구</p><div class="rfg" style="margin-bottom:10px"><textarea id="rfdmsg" readonly aria-label="카톡 문구">${esc(r.message||'')}</textarea></div><button class="rfa" data-a="cancel" type="button">이 회수 요청 취소</button>${again()}`;
  }
  function listHtml(){
    const it=(S.list.items||[]).filter(r=>S.filter==='all'||r.status==='ready'||r.status==='sent');
    const seg=`<div style="margin-bottom:12px"><div class="rfs"><button data-a="f-open" aria-pressed="${S.filter==='open'}">받을 것</button><button data-a="f-all" aria-pressed="${S.filter==='all'}">전체</button></div></div>`;
    if(!it.length) return seg+`<div class="rfg rfe">${S.filter==='open'?'돌려받을 돈이 없습니다':'회수 요청이 없습니다'}<br>작업표의 입금 칸에서 오른쪽 클릭으로 시작합니다</div>`;
    return seg+`<div class="rfg rfsc" style="margin:0"><table><thead><tr><th>받는 분</th><th class="r">금액</th><th>상태</th><th>작업</th></tr></thead><tbody>${it.map(r=>{ const n=days(r.sentAt);
      const st=r.conflict&&(r.status==='ready'||r.status==='sent')?'<b class="rfwn">확인 필요</b>':r.status==='sent'?`요청함, ${n?n+'일째':'오늘'}`:r.status==='returned'?`반환 확인 ${when(r.returnedAt,1)}`:LABEL[r.status]||'';
      return `<tr><td><button class="rfa" data-a="open" data-id="${esc(r.id)}" type="button"><b>${esc(r.name)}</b></button></td><td class="r">${won(r.amount)}</td><td><i class="rfd ${esc(r.status)}"></i>${st}</td><td>${esc(r.workLabel||'')}</td></tr>`; }).join('')}</tbody></table></div>`;
  }
  function footer(){
    const b=(a,t,p,dis)=>`<button class="rfbt${p?' p':''}" data-a="${a}" type="button" ${dis||S.busy?'disabled':''}>${t}</button>`;
    if(S.err) return `<p></p>${b('retry','다시 불러오기')}`;
    if(S.tab==='list'){ const m=S.list&&S.list.summary; return `<p>${m?`아직 돌려받지 못한 금액 ${won(m.waitingAmount)}, ${Number(m.waitingCount||0)}건`:''}</p>${b('account','받을 계좌')}`; }
    if(S.req){ const r=S.req;
      if(r.conflict&&r.status!=='returned'&&r.status!=='cancelled') return `<p>어느 쪽 입금이 맞는지 확인해 주세요</p>${r.status==='sent'?b('returned','반환 입금 확인'):''}`;
      if(r.status==='ready') return `<p>카톡에 붙여 넣어 보낸 뒤 기록해 주세요</p>${b('copy','문구 복사')}${b('sent','카톡 보냄으로 기록',1)}`;
      if(r.status==='sent') return `<p>${when(r.sentAt)} 요청함. 입금되면 확인해 주세요</p>${b('copy','문구 복사')}${b('returned','반환 입금 확인',1)}`;
      if(r.status==='returned') return `<p>${when(r.returnedAt)} 반환 확인</p>${b('reopen','확인 되돌리기')}`;
      return `<p>취소한 요청입니다. 링크에서 보내기 버튼이 사라졌습니다</p>`; }
    if(!S.look) return '<p></p>';
    if(S.look.choices) return '<p>줄을 고르면 입금 내역을 찾습니다</p>';
    const f=firstOf(), s=secondOf();
    const why=!f?'처음 입금을 골라 주세요':!s||!s.at?'중복 입금을 골라 주세요':S.first===S.second&&!S.manual?'서로 다른 이체를 골라 주세요':s.amount!==f.amount?'두 이체의 금액이 같아야 합니다':new Date(s.at)<new Date(f.at)?'중복 입금이 처음 입금보다 나중이어야 합니다':!S.sure?'은행 앱에서 확인하고 체크해야 문구를 만들 수 있습니다':'';
    return `<p>${why||'만들면 카톡 문구와 링크가 나옵니다'}</p>${b('create','회수 문구 만들기',1,!!why)}`;
  }
  function draw(){
    const ov=$id('rfdov'); if(!ov||!S) return;
    const old=ov.querySelector('.rfb'), top=old?old.scrollTop:0, ae=document.activeElement, keep=ae&&ov.contains(ae)?(ae.id?'#'+ae.id:ae.name?`[name="${ae.name}"][value="${CSS_escape(ae.value)}"]`:ae.dataset.a?`[data-a="${ae.dataset.a}"]`:''):'';
    const body=S.err?`<div class="rfe">${esc(S.err)}</div>`:S.tab==='list'?(S.list?listHtml():'<div class="rfe">불러오는 중</div>'):S.req?reqHtml():S.look?(S.look.choices?choiceHtml():pickHtml()):S.who?'<div class="rfe">불러오는 중</div>':'<div class="rfe">작업표의 입금 칸에서 오른쪽 클릭으로 시작합니다</div>';
    ov.innerHTML=`<div class="rfw" role="dialog" aria-modal="true" aria-label="중복입금 회수"><div class="rfh"><h1>중복입금 회수</h1><button class="rfx" data-a="close" type="button" aria-label="닫기" title="닫기"><svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M1 1l8 8M9 1L1 9"/></svg></button></div>
<div class="rft"><div class="rfs"><button data-a="t-req" type="button" aria-pressed="${S.tab==='req'}" ${S.who||S.req?'':'disabled'}>회수 요청</button><button data-a="t-list" type="button" aria-pressed="${S.tab==='list'}">회수 목록</button></div></div>
<div class="rfb">${body}</div><div class="rff">${footer()}</div></div>`;
    const m=$id('rfdmsg'); if(m) m.style.height=m.scrollHeight+2+'px';
    ov.querySelector('.rfb').scrollTop=top;
    if(keep){ try{ const n=ov.querySelector(keep); if(n) n.focus({preventScroll:true}); }catch(_){} }
    ov.onclick=onClick; ov.onchange=onChange; ov.oninput=e=>{ if(e.target.id==='rfdat') onChange(e); };   // 사파리는 칸을 벗어나야 change 를 준다
  }
  function CSS_escape(v){ return String(v||'').replace(/["\\]/g,'\\$&'); }

  function onChange(e){
    const t=e.target; if(!S) return;
    if(t.name==='rfdf'){ S.first=t.value; S.sure=false; S.why=''; }
    else if(t.name==='rfds'){ S.second=t.value; S.manual=null; S.sure=false; S.why=''; }
    else if(t.name==='rfdc'){ S.bankKey=t.value; return; }
    else if(t.id==='rfdat'){ if(S.manual&&S.manual.at===t.value) return; S.manual={at:t.value}; S.sure=false; S.why=''; $id('rfdtail').innerHTML=tailHtml(); $id('rfdov').querySelector('.rff').innerHTML=footer(); return; }
    else if(t.id==='rfdsure') S.sure=t.checked;
    else return;
    draw();
  }
  async function act(path,body,okMsg){
    if(S.busy) return false; const me=S; S.busy=true; draw();
    let r=null; try{ r=await api(BASE+path,{method:'POST',body:JSON.stringify(body||{})}); }catch(_){ r=null; }
    me.busy=false;
    if(S!==me){ toast(r&&r.ok?'닫은 창의 처리가 끝났습니다. 회수 목록에서 확인해 주세요':'닫은 창의 처리가 끝났는지 회수 목록에서 확인해 주세요',4000); return false; }
    if(!r||!r.ok){ if(r&&r.code==='recipient_unconfirmed'){ S.why=r.confirmText||r.error||''; S.sure=false; } draw(); toastErr(_wdErr(r,r?'처리하지 못했습니다':'응답을 받지 못했습니다. 회수 목록에서 처리됐는지 확인해 주세요'));
      if(r&&r.code==='already_requested'&&r.requestId) await loadReq(r.requestId);
      else if(r&&r.code==='state_changed'&&S.req) await loadReq(S.req.id);
      return false; }
    S.req=r.request||S.req; if(okMsg) toast(okMsg); draw(); return true;
  }
  async function onClick(e){
    const b=e.target.closest&&e.target.closest('[data-a]'); if(!b||!S||b.disabled) return;
    const a=b.dataset.a, id=S.req&&encodeURIComponent(S.req.id);
    if(S.busy&&a!=='close') return;
    if(a==='close') close();
    else if(a==='t-list') loadList();
    else if(a==='t-req'){ if(S.tab==='req') return; if(S.req) loadReq(S.req.id); else { S.tab='req'; S.err=''; if(S.look) draw(); else loadWho(S.who); } }
    else if(a==='f-open'||a==='f-all'){ S.filter=a.slice(2); draw(); }
    else if(a==='open'){ S.who=null; S.look=null; loadReq(b.dataset.id); }
    else if(a==='pick') loadWho({participantId:b.dataset.id});
    else if(a==='fresh') loadWho({participantId:(S.look&&S.look.person&&S.look.person.participantId)||S.who.participantId,sheetId:S.who.sheetId,tabName:S.who.tabName,rowIndex:S.who.rowIndex,fresh:true});
    else if(a==='retry'){ if(S.tab==='list') loadList(); else if(S.who) loadWho(S.who); else loadList(); }
    else if(a==='manual'){ S.manual={at:''}; S.second=''; S.sure=false; S.why=''; draw(); }
    else if(a==='manualoff'){ S.manual=null; S.sure=false; S.why=''; draw(); }
    else if(a==='account') account();
    else if(a==='copy'){ if(await _copyText(S.req.message||'')) toast('문구를 복사했습니다'); else toastErr('복사하지 못했습니다. 문구를 직접 선택해 복사해 주세요'); }
    else if(a==='create'){
      const w=S.look.person||{}, f=firstOf(), body={participantId:w.participantId||S.who.participantId,firstKey:S.first,recipientConfirmed:S.sure};
      if(S.manual) body.manual={at:S.manual.at,amount:f.amount}; else body.secondKey=S.second;
      if(await act('',body)){ S.cands=[]; draw(); if(await _copyText(S.req.message||'')) toast('문구를 만들고 복사했습니다'); }
    }
    else if(a==='sent'){ if(await act('/'+id+'/sent',{},'요청한 날짜를 기록했습니다')) loadReq(S.req.id); }
    else if(a==='returned'){ if(confirm(`${S.req.name}님에게서 ${won(S.req.amount)}이 들어온 것을 통장에서 확인했나요?`)) act('/'+id+'/returned',S.bankKey?{bankKey:S.bankKey}:{},'반환 완료로 기록했습니다'); }
    else if(a==='reopen'){ if(confirm('반환 확인을 되돌릴까요? 리뷰어 화면에 보내기 버튼이 다시 나옵니다.')&&await act('/'+id+'/reopen',{},'확인을 되돌렸습니다')) loadReq(S.req.id); }
    else if(a==='cancel'){ const why=(prompt('취소하는 이유를 적어 주세요')||'').trim(); if(why) act('/'+id+'/cancel',{reason:why},'회수 요청을 취소했습니다'); }
  }
  /* 반환받을 회사 계좌 — 서버가 관리자만 허용한다. */
  async function account(){
    const g=await (async()=>{ const mine=seq; let r=null; try{ r=await api('/api/trackb/payment/refund-account'); }catch(_){} return mine===seq&&S?{r}:null; })(); if(!g) return;
    if(!g.r||!g.r.ok){ toastErr(_wdErr(g.r,'받을 계좌를 불러오지 못했습니다')); return; }
    const c=g.r.account||{};
    const bank=prompt('돌려받을 은행 이름',c.bank||'케이뱅크'); if(bank===null) return;
    const no=prompt('계좌번호(숫자)',c.account||''); if(no===null) return;
    const holder=prompt('예금주(통장에 표시되는 이름)',c.holder||''); if(holder===null) return;
    if(/[^\d\s-]/.test(no)||!/^\d{10,16}$/.test(no.replace(/\D/g,''))){ toastErr('계좌번호는 숫자 10~16자리로 적어 주세요'); return; }
    const sent=Number(g.r.sentCount||0), lc=g.r.lastChange;
    if(!confirm(`리뷰어에게 보이는 계좌를 바꿉니다.\n\n${bank.trim()} ${no.replace(/\D/g,'')}\n예금주 ${holder.trim()}\n${sent?`\n이미 카톡을 보낸 요청 ${sent}건의 문구에는 옛 계좌가 적혀 있습니다.\n`:''}${lc?`\n지난 변경: ${when(lc.at)} ${lc.by||''}\n`:''}\n맞나요?`)) return;
    let r=null; try{ r=await api('/api/trackb/payment/refund-account',{method:'POST',body:JSON.stringify({bank:bank.trim(),account:no.replace(/\D/g,''),holder:holder.trim(),confirm:true})}); }catch(_){}
    if(!r||!r.ok) toastErr(_wdErr(r,'계좌를 저장하지 못했습니다')); else toast('받을 계좌를 저장했습니다');
  }

  window.openPaymentRefund=function(who){ open({}); loadWho(who); };
  window.openPaymentRefundList=function(){ open({tab:'list'}); loadList(); };
})();
