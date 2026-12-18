/* Purchase capture self-service: no shared-page state or legacy upload writes. */
(function (global) {
  'use strict';
  let reviewer = null, staff = null, homeBanner = null, generation = 0;
  const saveLabels = {saved:'사진 접수',failed:'저장 실패',unknown:'연결 확인 중',missing:'사진 미접수',uploading:'사진 저장 중'};
  const reviewLabels = {not_requested:'',pending:'담당자 확인 중',needs_photo:'사진 보완 필요',confirmed:'사진 확인 완료'};
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = String(text);
    if (cls) node.className = cls;
    return node;
  }
  function button(text, action, fn) {
    const b = el('button',text); b.type='button'; b.dataset.action=action;
    b.addEventListener('click',fn); return b;
  }
  function identityOf(user) {
    // A renewed credential is not a different reviewer account.
    return JSON.stringify(user,function(key,value){return key==='reviewerToken'?undefined:value;});
  }
  function alive(c) {
    return !c.dead && (c.staff ? staff : c.banner ? homeBanner : reviewer) === c && c.root.isConnected &&
      c.identity === identityOf(c.user);
  }
  function errorText(error) {
    if(error.code==='CAPTURE_REFRESH_REQUIRED')return '사진 저장 기능이 바뀌었어요. 새로고침 후 다시 저장해 주세요.';
    return ({401:'로그인이 만료됐어요. 다시 로그인해 주세요.',403:'이 사진을 처리할 권한이 없어요.',404:'이 주문이나 요청을 찾을 수 없어요.',409:'사진이나 처리 상태가 바뀌었어요. 새로 확인해 주세요.',413:'사진이 너무 커요. 작은 사진으로 다시 선택해 주세요.',503:'지금은 처리할 수 없어요. 잠시 뒤 다시 시도해 주세요.'})[error.status] || '연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.';
  }
  function stale() { const e=new Error('stale'); e.stale=true; return e; }
  async function api(c,path,body) {
    const seq=c.generation;
    for (let attempt=0;attempt<2;attempt++) {
      const token=await (attempt ? c.getToken({forceRefresh:true}) : c.getToken());
      if(!alive(c)||seq!==c.generation) throw stale();
      if(!token) throw Object.assign(new Error('auth'),{status:401});
      const headers=c.staff ? {Authorization:'Bearer '+token} : {'X-Reviewer-Token':token};
      if(body) headers['Content-Type']='application/json';
      const response=await global.fetch(c.base+path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,credentials:'omit',cache:'no-store'});
      if(!alive(c)||seq!==c.generation) throw stale();
      if(response.status===401 && attempt===0) continue;
      let data; try {data=await response.json();} catch (_) {throw new Error('invalid response');}
      if(!alive(c)||seq!==c.generation) throw stale();
      if(!response.ok||!data||data.ok!==true) throw Object.assign(new Error('api'),{status:response.status,code:data&&data.code});
      return data;
    }
  }
  // 리뷰어가 지금 손볼 것이 있는 갈래 = 사진 미접수·저장 실패·연결 확인 중·저장 중·보완 요청(결정 370).
  // 펼쳐 보이기(renderItem)·홈 한 줄 알림 건수·창의 「보완 필요」 묶음이 모두 이 판정 하나를 쓴다.
  function channelNeedsAction(ch) {return ch.reviewState==='needs_photo'||['failed','missing','unknown','uploading'].includes(ch.saveState);}
  function needsAction(item) {return Array.isArray(item.channels)&&item.channels.some(channelNeedsAction);}
  function itemValid(c,item) {
    return item && item.orderSubmissionId!=null && Array.isArray(item.channels) &&
      item.channels.every(ch=>ch && ['single','naver','coupang'].includes(ch.channel) && Array.isArray(ch.photos) && ch.photos.every(p=>p && typeof p==='object')) &&
      (c.order==null || String(item.orderSubmissionId)===c.order);
  }
  function endpoint(c) {return c.staff?'/api/trackb/purchase-capture-checks/'+encodeURIComponent(c.requestId):'/api/reviewer/purchase-captures'+(c.order==null?'':'/'+encodeURIComponent(c.order));}
  function staffTarget(item,requestId) {
    const matches=item.channels.filter(ch=>ch.request && String(ch.request.id)===String(requestId));
    return matches.length===1?matches[0]:null;
  }
  // 휴대폰 뒤로가기 = 열린 창 닫기(결정 372 의 RhSheetBack). 리뷰어 홈에만 있고, 없으면(직원 화면 등) 아무 일도 안 한다.
  function backOpened(id,close){try{if(global.RhSheetBack)global.RhSheetBack.opened(id,close);}catch(_){}}
  function backClosed(id){try{if(global.RhSheetBack)global.RhSheetBack.closed(id);}catch(_){}}
  function dispose(c) {
    if(!c) return;
    c.dead=true; c.pending=null;
    if(c.photoDialog){c.photoDialog.remove();backClosed('rpc-photo');}
    if(c.dialog&&!c.staff) backClosed('rpc-dialog');
    if(c.unload) global.removeEventListener('beforeunload',c.unload);
    if(c.dialog) c.dialog.remove(); else c.root.replaceChildren();
  }
  function context(opts,isStaff,container) {
    const base=String(opts.apiBase||'').replace(/\/$/,'').replace(/\/api$/,'');
    const c={staff:isStaff,user:opts.user,identity:identityOf(opts.user),getToken:opts.getToken,base,generation:++generation,root:container,order:opts.orderSubmissionId==null?null:String(opts.orderSubmissionId),requestId:opts.requestId==null?null:String(opts.requestId),onChanged:opts.onChanged,onOpenThread:opts.onOpenThread,busy:false,pending:null};
    c.folds=new Map();c.problems=new Map();
    c.unload=e=>{if(c.busy){e.preventDefault();e.returnValue='';}};
    global.addEventListener('beforeunload',c.unload);
    return c;
  }
  function shell(c) {
    c.root.classList.remove('rpc-bannerhost');c.root.classList.add('rpc');
    c.content=el('div',null,'rpc-content');c.message=el('p',null,'rpc-message');c.message.setAttribute('role','status');
    c.root.replaceChildren(c.message,c.content);
  }
  function modal(opts,isStaff,compact) {
    const sheet=!isStaff&&compact===true;
    const dialog=el('dialog',null,'rpc rpc-dialog'+(sheet?' rpc-sheet':''));
    const head=el('header');head.append(el('h2',isStaff?'구매캡처 확인':sheet?'구매캡처':'구매캡처 확인'));
    const root=el('div');dialog.append(head,root);document.body.append(dialog);
    const c=context(opts,isStaff,root);c.dialog=dialog;c.compact=sheet;c.onClosed=sheet?opts.onClosed:null;
    const close=()=>{dispose(c);if(c.onClosed){try{c.onClosed();}catch(_){/* 홈 알림 새로고침 실패가 창 닫기를 막지 않는다 */}}};
    const x=button(sheet?'':'닫기','close',()=>{if(c.busy){c.message.textContent='사진 처리가 끝날 때까지 기다려 주세요.';return;}close();});
    if(sheet){x.classList.add('rpc-x');x.setAttribute('aria-label','닫기');x.title='닫기';
      // 아이콘 글꼴(외부)이 안 떠도 보이게 그림으로 그린다
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 12 12');svg.setAttribute('width','11');svg.setAttribute('height','11');svg.setAttribute('aria-hidden','true');
      const line=document.createElementNS('http://www.w3.org/2000/svg','path');line.setAttribute('d','M2 2l8 8M10 2l-8 8');line.setAttribute('stroke','currentColor');line.setAttribute('stroke-width','1.8');line.setAttribute('stroke-linecap','round');svg.append(line);x.append(svg);
      dialog.prepend(el('div',null,'rpc-grab'));}
    head.append(x);
    dialog.addEventListener('cancel',e=>{e.preventDefault();if(!c.busy) close();});
    if(sheet)dialog.tabIndex=-1;
    dialog.showModal();if(sheet)dialog.focus();shell(c);
    // 뒤로가기로 닫기 — 사진 처리 중이면 닫지 않고 안내한 뒤 뒤로가기 칸을 다시 받는다(다음 뒤로가기가 홈을 떠나지 않게)
    if(!isStaff){const onBack=()=>{if(c.dead)return;if(c.busy){c.message.textContent='사진 처리가 끝날 때까지 기다려 주세요.';backOpened('rpc-dialog',onBack);return;}close();};backOpened('rpc-dialog',onBack);}
    return c;
  }
  // 결정 504 — 아래에서 올라오는 창(.rpc-sheet)은 열린 뒤에야 목록을 불러와 채워 창이 위로 자라며 밀린다(실측 0.44). 창 자신을 목록 조회(load)가 끝날 때까지만 가렸다 한꺼번에 보인다.
  // layout-settle.js(결정 476) 한 벌 — visibility 하나·2.5초·조회 실패도 끝남·도우미 없음=가림 0. 뒷배경(::backdrop)은 열자마자 어두워진다. 직원 창·compact 아닌 창은 그대로(새 요청 0 — 이미 하는 load 를 기다릴 뿐).
  function holdSheetUntil(c,loading) {
    try {
      if(!c||!c.compact||!c.dialog||!global.RhSettle||typeof global.RhSettle.holdUntil!=='function') return;
      global.RhSettle.holdUntil(c.dialog,[loading],2500);
      // 가려지는 순간 브라우저가 창의 초점(dialog.focus())을 놓는다 — 풀리면 종전처럼 창에 초점을 되돌린다(다른 곳에 이미 초점이 있으면 건드리지 않음).
      const dialog=c.dialog;
      if(typeof global.MutationObserver==='function') {
        const mo=new global.MutationObserver(()=>{
          if(dialog.classList.contains('rh-hold'))return;
          mo.disconnect();
          if(!c.dead&&dialog.isConnected&&dialog.open&&!dialog.contains(document.activeElement)) dialog.focus();
        });
        mo.observe(dialog,{attributes:true,attributeFilter:['class']});
      }
    } catch (_) { /* 가리지 못해도 창은 종전대로 */ }
  }
  function photo(c,p,index) {
    const wrap=el('div',null,'rpc-thumb');
    const label=(p.isSupplement?'추가':'원본')+' '+(index+1);
    wrap.append(el('span',label));
    if(!p.fileId) {wrap.append(el('span','사진 연결 확인 불가'));return wrap;}
    // Public contract supplies fileId only; never trust an arbitrary response URL.
    const url=c.base+'/api/drive/image/'+encodeURIComponent(String(p.fileId));
    const b=button('','photo',()=>{
      if(!alive(c)) return;
      if(c.photoDialog){c.photoDialog.remove();backClosed('rpc-photo');}
      const view=el('dialog',null,'rpc rpc-photo-dialog');
      c.photoDialog=view;
      const img=el('img');img.alt=label;img.src=url;
      const shut=()=>{view.remove();if(c.photoDialog===view)c.photoDialog=null;backClosed('rpc-photo');};
      view.append(button('닫기','close-photo',shut),img);
      view.addEventListener('cancel',e=>{e.preventDefault();shut();});
      document.body.append(view);view.showModal();
      if(!c.staff)backOpened('rpc-photo',()=>{view.remove();if(c.photoDialog===view)c.photoDialog=null;});
      img.addEventListener('error',()=>{img.replaceWith(el('p','사진 연결 확인 불가 · 저장 기록과는 별개예요.'));});
    });
    b.setAttribute('aria-label',label+' 전체 보기');
    const img=el('img');img.alt=label;img.loading='lazy';img.src=url;
    img.addEventListener('error',()=>{img.hidden=true;b.append(el('span','사진 연결 확인 불가'));},{once:true});
    b.append(img);wrap.append(b);
    if(p.createdAt) wrap.append(el('small',p.createdAt));
    return wrap;
  }
  function lock(c,value) {
    c.busy=value;
    c.root.querySelectorAll('button,input,textarea').forEach(n=>{if(value){n.dataset.wasDisabled=n.disabled?'1':'0';n.disabled=true;}else if(n.dataset.wasDisabled!=null){n.disabled=n.dataset.wasDisabled==='1';delete n.dataset.wasDisabled;}});
    if(c.dialog) c.dialog.querySelector('header button').disabled=value;
  }
  function capability(c,ch,b,key) {
    b.disabled=!ch.capabilities || ch.capabilities[key]!==true || !ch.evidenceHash;
    if(b.disabled){const why=(ch.capabilities&&ch.capabilities.reason)||'현재 이 작업을 사용할 수 없어요. 상태를 새로 확인해 주세요.';b.title=why;c.append(el('p',why,'rpc-muted'));}
  }
  async function readFile(file) {
    if(!file||!['image/jpeg','image/png','image/webp'].includes(file.type)) throw Object.assign(new Error('file'),{friendly:'PNG·JPG·WEBP 사진을 선택해 주세요.'});
    if(global.ImageShrink&&global.ImageShrink.fromFile) {
      const data=await global.ImageShrink.fromFile(file,1920,0.8,{longest:true});
      if(data&&data.base64&&data.base64.length<=6000000) return data;
      throw Object.assign(new Error('file'),{friendly:'사진을 읽지 못했거나 너무 커요. 다른 사진을 선택해 주세요.'});
    }
    if(file.size>4500000) throw Object.assign(new Error('file'),{friendly:'사진이 너무 커요. 작은 사진으로 다시 선택해 주세요.'});
    return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve({base64:String(r.result).split(',')[1],mime:file.type});r.onerror=()=>reject(new Error('read'));r.readAsDataURL(file);});
  }
  async function write(c,path,body,success,orderId) {
    if(c.busy||!alive(c)) return;
    lock(c,true);c.message.textContent='처리 중이에요…';
    try {
      const data=await api(c,path,body);
      if(!itemValid(c,data.item) || (orderId!=null && String(data.item.orderSubmissionId)!==String(orderId))) throw new Error('wrong order');
      const channel=c.staff?c.staffChannel:body.channel;
      if(!data.item.channels.some(ch=>ch.channel===channel)) throw new Error('wrong channel');
      if(c.staff && (!data.request || String(data.request.id)!==c.requestId)) throw new Error('wrong request');
      if(c.staff && (!staffTarget(data.item,c.requestId) || staffTarget(data.item,c.requestId).channel!==c.staffChannel)) throw new Error('wrong request channel');
      if(c.pending && body.requestKey===c.pending.body.requestKey) c.pending=null;
      await load(c);
      if(alive(c)&&!c.loadFailed){c.message.textContent=success;if(c.onChanged){try{c.onChanged(data);}catch(_){/* Parent refresh failure must not relabel a committed decision. */}}}
    } catch(e) {
      if(!alive(c)||e.stale) return;
      // A lost response is not a failed save. Re-read, but never infer receipt from photo count.
      await load(c);
      if(alive(c)) c.message.textContent=errorText(e)+(c.loadFailed?' 내역을 불러오지 못했어요. 접수 여부를 확인하지 못했어요.':' 접수 여부는 다시 조회했어요. 성공으로 확정하지 않았어요.');
    } finally {if(alive(c)){lock(c,false);render(c);}}
  }
  function renderItem(c,item) {
    const box=el('section',null,'rpc-item');
    box.append(el('h3',item.displayName||'구매캡처'),el('p',item.participantName||'','rpc-muted'));
    for(const ch of item.channels) {
      const section=el('details');section.dataset.channel=ch.channel;
      const foldKey=JSON.stringify([String(item.orderSubmissionId),ch.channel]);
      section.dataset.foldKey=foldKey;
      section.open=c.folds.has(foldKey)?c.folds.get(foldKey):channelNeedsAction(ch);
      section.addEventListener('toggle',()=>{if(section.isConnected)c.folds.set(foldKey,section.open);});
      const saveLabel=ch.saveState==='saved'?'구매캡처 제출 완료':(saveLabels[ch.saveState]||'저장 상태 확인 불가');
      const reviewLabel=Object.hasOwn(reviewLabels,ch.reviewState)?reviewLabels[ch.reviewState]:'확인 상태 없음';
      const summary=el('summary');summary.append(el('strong',ch.channel==='single'?(ch.label||'구매캡처'):(ch.label||ch.channel)+' 구매캡처'),el('span',saveLabel+(reviewLabel?' · '+reviewLabel:'')));section.append(summary);
      const body=el('div',null,'rpc-section');
      if(ch.reason)body.append(el('p',ch.reason,'rpc-reason'));
      const photos=el('div',null,'rpc-photos');(Array.isArray(ch.photos)?ch.photos:[]).forEach((p,i)=>photos.append(photo(c,p,i)));body.append(photos);
      if(ch.request){body.append(el('p','확인 요청 · '+(reviewLabels[ch.request.status]||ch.request.status||'상태 확인 불가'),'rpc-muted'));if(ch.request.note)body.append(el('p',ch.request.note));}
      if(!c.staff) reviewerActions(c,item,ch,body);
      section.append(body);box.append(section);
    }
    box.append(el('p','사진 확인과 명의·리뷰·입금 승인은 별개예요.','rpc-muted'));
    return box;
  }
  // 홈 창(compact): 주문 한 줄씩 · 보완 필요 묶음이 위 · 누른 줄만 펼침(한 번에 하나)
  // 창의 줄 표시는 짧게(승인 시안 그대로). 자세한 상태 글자(saveLabels·reviewLabels)는 종전 펼침 목록·직원 창이 쓴다.
  function chipOf(ch) {
    if(ch.reviewState==='needs_photo')return ['보완 필요','bad'];
    if(ch.saveState==='missing'||ch.saveState==='failed')return ['사진 없음','bad'];
    if(ch.saveState==='unknown'||ch.saveState==='uploading')return ['확인 중','mid'];
    if(ch.reviewState==='pending')return ['담당자 확인 중','mid'];
    if(ch.reviewState==='confirmed')return ['확인 완료','ok'];
    if(ch.saveState==='saved')return ['접수됨','ok'];
    return ['상태 확인 불가','mid'];
  }
  // 줄 왼쪽 작은 상품 사진(공고 썸네일). https 주소만 · 없거나 안 뜨면 회색 빈 자리(줄 높이 그대로).
  function productThumb(item) {
    const box=el('span',null,'rpc-rowthumb');box.setAttribute('aria-hidden','true');
    const url=typeof item.thumbnailUrl==='string'&&/^https:\/\/[^\s"'<>\\]+$/.test(item.thumbnailUrl)?item.thumbnailUrl:'';
    if(url){const img=el('img');img.alt='';img.loading='lazy';img.decoding='async';img.src=url;img.addEventListener('error',()=>{img.remove();box.classList.add('empty');},{once:true});box.append(img);}
    else box.classList.add('empty');
    return box;
  }
  function compactRow(c,item) {
    const key='row:'+String(item.orderSubmissionId),open=c.folds.get(key)===true;
    const row=el('div',null,'rpc-row'+(open?' open':''));row.dataset.order=String(item.orderSubmissionId);
    const head=el('button',null,'rpc-rowhead');head.type='button';head.dataset.action='row';head.setAttribute('aria-expanded',open?'true':'false');
    const main=el('span',null,'rpc-rowmain');main.append(el('span',item.displayName||'구매캡처','rpc-rowname'),el('span',item.participantName||'','rpc-rowwho'));
    const chips=el('span',null,'rpc-chips');
    item.channels.forEach(ch=>{const [text,tone]=chipOf(ch);chips.append(el('span',(item.channels.length>1?(ch.label||ch.channel)+' ':'')+text,'rpc-chip '+tone));});
    head.append(productThumb(item),main,chips,el('span','›','rpc-caret'));
    head.addEventListener('click',()=>{if(c.busy)return;[...c.folds.keys()].forEach(k=>{if(k.startsWith('row:'))c.folds.delete(k);});if(!open)c.folds.set(key,true);render(c);});
    row.append(head);
    if(open)for(const ch of item.channels){
      const body=el('div',null,'rpc-rowbody');body.dataset.channel=ch.channel;
      if(item.channels.length>1)body.append(el('p',(ch.label||ch.channel)+' 구매캡처','rpc-rowlabel'));
      if(ch.reason)body.append(el('p',ch.reason,'rpc-reason'));
      const photos=el('div',null,'rpc-photos');(Array.isArray(ch.photos)?ch.photos:[]).forEach((p,i)=>photos.append(photo(c,p,i)));if(photos.childNodes.length)body.append(photos);
      if(ch.request&&ch.request.note&&ch.request.note!==ch.reason)body.append(el('p',ch.request.note,'rpc-muted'));
      reviewerActions(c,item,ch,body);row.append(body);
    }
    return row;
  }
  function renderCompact(c) {
    const need=c.items.filter(needsAction),rest=c.items.filter(i=>!needsAction(i));
    const group=(label,tone,list)=>{c.content.append(el('p',label,'rpc-grp'+(tone?' '+tone:'')));const g=el('div',null,'rpc-group');list.forEach(i=>g.append(compactRow(c,i)));c.content.append(g);};
    if(need.length)group('보완 필요 '+need.length+'건','bad',need);
    if(rest.length)group('사진 낸 주문 '+rest.length+'건','',rest);
    if(!c.items.length)c.content.append(el('p','지금 표시할 구매캡처 내역이 없어요.','rpc-muted'));
    if(c.hasMore)c.content.append(el('p','표시되지 않은 내역이 더 있을 수 있어요.','rpc-muted'));
    if(c.items.length)c.content.append(el('p','줄을 누르면 사진 추가·확인 요청을 할 수 있어요. 사진 확인과 명의·리뷰·입금 승인은 별개예요.','rpc-foot'));
  }
  function reviewerActions(c,item,ch,body) {
    const path='/api/reviewer/purchase-captures/'+encodeURIComponent(item.orderSubmissionId);
    const actions=el('div',null,'rpc-actions');
    const input=el('input');input.type='file';input.accept='image/jpeg,image/png,image/webp';input.hidden=true;
    const add=button('사진 추가','add',()=>input.click());capability(body,ch,add,'canAdd');
    input.addEventListener('change',async()=>{
      if(c.busy||!alive(c)||!input.files[0])return;
      lock(c,true);c.message.textContent='사진을 준비하고 있어요…';
      try {
        const data=await readFile(input.files[0]);if(!alive(c))return;
        c.pending={order:String(item.orderSubmissionId),channel:ch.channel,path:path+'/supplements',body:{channel:ch.channel,imageBase64:data.base64,mimeType:data.mime,requestKey:global.crypto.randomUUID(),expectedEvidenceHash:ch.evidenceHash,requestCheck:false}};
        c.message.textContent='선택한 사진을 저장해 주세요. 기존 사진은 그대로 남아요.';
      }catch(e){if(alive(c))c.message.textContent=e.friendly||'사진을 읽지 못했어요.';}
      finally{if(alive(c)){lock(c,false);render(c);}}
    });
    const note=el('textarea');note.placeholder='확인할 내용 (선택)';note.setAttribute('aria-label',(ch.label||ch.channel)+' 확인할 내용');note.maxLength=1000;
    if(c.compact)note.addEventListener('input',()=>{note.style.height='';const h=note.scrollHeight+2;if(h>42)note.style.height=Math.min(h,120)+'px';note.style.overflowY=h>120?'auto':'';});   // 창에서는 한 줄로 두고 적는 만큼 늘린다
    const request=button('이미 제출했어요 · 확인 요청','request',()=>write(c,path+'/check-requests',{channel:ch.channel,expectedEvidenceHash:ch.evidenceHash,note:note.value.trim()},'확인 요청을 접수했어요. 담당자 확인을 기다려 주세요.',item.orderSubmissionId));
    capability(body,ch,request,'canRequestCheck');
    actions.append(add,input,request);
    const controls=el('div',null,'rpc-controls');controls.append(actions,note);
    const problemKey=JSON.stringify([String(item.orderSubmissionId),ch.channel]);
    if(ch.saveState==='saved'&&ch.reviewState!=='needs_photo'){
      const toggle=button('사진에 문제가 있나요?','problem',()=>{
        const open=controls.hidden;c.problems.set(problemKey,open);controls.hidden=!open;toggle.setAttribute('aria-expanded',String(open));
      });
      controls.hidden=c.problems.get(problemKey)!==true;toggle.setAttribute('aria-expanded',String(!controls.hidden));
      body.append(toggle);
    }
    body.append(controls);
    if(c.pending && c.pending.order===String(item.orderSubmissionId)&&c.pending.channel===ch.channel) {
      const pending=c.pending;
      const consent=el('input');consent.type='checkbox';consent.checked=pending.body.requestCheck===true;consent.disabled=pending.attempted===true;
      const label=el('label','사진 저장 후 담당자에게 확인 요청','rpc-consent');label.prepend(consent);
      consent.addEventListener('change',()=>{if(!pending.attempted)pending.body.requestCheck=consent.checked;});
      const save=button('사진 저장 · 다시 시도','save',()=>{
        if(ch.capabilities?.canSaveWithoutCheck!==true)return;
        pending.attempted=true;
        write(c,pending.path,pending.body,pending.body.requestCheck?'사진을 접수하고 담당자에게 확인을 요청했어요.':'사진을 접수했어요. 확인 요청은 보내지 않았어요.',pending.order);
      });
      save.disabled=ch.capabilities?.canSaveWithoutCheck!==true;
      body.append(el('p','선택한 추가 사진 · 아직 접수 여부를 확정하지 않았어요.','rpc-muted'),label,save);
      if(save.disabled)body.append(el('p','사진 저장 기능을 업데이트 중이에요. 잠시 후 새로고침해 주세요.','rpc-muted'));
    }
    if(ch.request&&c.onOpenThread)body.append(button('문의 보기','thread',()=>c.onOpenThread(ch.request)));
  }
  function render(c) {
    if(!alive(c))return;
    // Read the DOM synchronously: native details.toggle may still be queued when
    // an already-small image helper resolves immediately after a user click.
    c.content.querySelectorAll('details[data-fold-key]').forEach(n=>c.folds.set(n.dataset.foldKey,n.open));
    c.content.replaceChildren();
    if(c.items&&c.compact)renderCompact(c);
    else if(c.items){for(const item of c.items)c.content.append(renderItem(c,item));if(!c.items.length)c.content.append(el('p','지금 표시할 구매캡처 내역이 없어요.'));if(c.hasMore)c.content.append(el('p','표시되지 않은 내역이 더 있을 수 있어요.','rpc-muted'));}
    if(c.loadFailed)c.content.append(button('다시 조회','reload',()=>load(c)));
    if(c.staff&&c.item&&c.request) staffActions(c);
    if(c.busy) { c.root.querySelectorAll('button,input,textarea').forEach(n=>{n.disabled=true;}); }
    if(c.loadFailed) c.root.querySelectorAll('[data-action="add"],[data-action="request"],[data-action="save"]').forEach(n=>{n.disabled=true;});
  }
  async function load(c) {
    if(!alive(c))return;
    const ticket=(c.readTicket||0)+1;c.readTicket=ticket;c.message.textContent='사진 내역을 확인하고 있어요…';
    try {
      const data=await api(c,endpoint(c));if(c.readTicket!==ticket||!alive(c))return;
      const items=c.staff||c.order!=null?[data.item]:data.items;
      if(!Array.isArray(items)||!items.every(i=>itemValid(c,i)))throw new Error('invalid item');
      if(c.staff){const target=staffTarget(data.item,c.requestId);if(!data.request||String(data.request.id)!==c.requestId||!target||(c.staffChannel&&c.staffChannel!==target.channel))throw new Error('invalid request');c.staffChannel=target.channel;c.order=String(data.item.orderSubmissionId);c.request=data.request;c.item=data.item;}
      c.items=items;c.hasMore=data.hasMore===true;c.loadFailed=false;c.message.textContent='';render(c);
    }catch(e){if(!alive(c)||e.stale||c.readTicket!==ticket)return;c.loadFailed=true;c.message.textContent=errorText(e)+' 내역을 불러오지 못했어요.';render(c);}
  }
  function staffActions(c) {
    const target=staffTarget(c.item,c.requestId);
    const section=el('section',null,'rpc-staff');
    if(target.evidenceChanged===true){
      section.append(el('h3','이전 확인 요청'),el('p','확인 요청 뒤 사진이 바뀌었어요. 현재 사진은 볼 수 있지만 이 요청으로 확인 완료나 보완 처리는 할 수 없어요.','rpc-reason'));
      c.content.append(section);return;
    }
    const note=el('textarea');note.setAttribute('aria-label','보완 사유');note.placeholder='보완이 필요하면 이유를 적어 주세요';note.maxLength=1000;
    const checked=el('input');checked.type='checkbox';const label=el('label','현재 요청 구매처의 사진을 직접 확인했어요');label.prepend(checked);
    function decide(decision){
      if(c.busy||!checked.checked)return;
      if(decision==='needs_photo'&&!note.value.trim()){c.message.textContent='보완 사유를 적어 주세요.';note.focus();return;}
      write(c,endpoint(c)+'/decision',{decision,note:note.value.trim(),expectedEvidenceHash:target.evidenceHash},decision==='confirmed'?'사진 확인 완료를 기록했어요.':'보완 사유를 전달했어요.');
    }
    section.append(el('h3',(target.label||target.channel)+' 사진 처리'),el('p','명의·입금 승인은 별도로 처리해 주세요.','rpc-muted'),label,note);
    const need=button('사진 보완 요청','needs_photo',()=>decide('needs_photo'));
    const confirm=button('사진 확인 완료','confirmed',()=>decide('confirmed'));
    need.disabled=confirm.disabled=true;
    checked.addEventListener('change',()=>{need.disabled=confirm.disabled=!checked.checked||!target.evidenceHash||c.loadFailed;});
    section.append(need,confirm);c.content.append(section);
  }
  // 리뷰어 홈: 한 줄 알림만 두고 목록은 창(compact)에서 연다(결정 370). 조회 실패는 「없음」으로 접지 않는다(결정 359).
  async function banner(opts) {
    const root=typeof opts.container==='string'?document.querySelector(opts.container):opts.container;
    if(!root)return;
    if(homeBanner)homeBanner.dead=true;   // 옛 응답은 버리되, 새 결과가 올 때까지 지금 줄은 그대로 둔다(깜빡임 없음)
    const c=context(opts,false,root);c.banner=true;homeBanner=c;
    global.removeEventListener('beforeunload',c.unload);   // 한 줄 알림은 쓰기를 하지 않는다
    root.classList.remove('rpc');root.classList.add('rpc-bannerhost');
    if(!root.querySelector(':scope>.rpc-banner'))root.replaceChildren();   // 종전 목록·안내 문구는 비운다
    const show=(text,count,go,tone,onClick)=>{
      const b=el('button',null,'rpc-banner'+(tone?' '+tone:''));b.type='button';b.dataset.action='banner';
      const t=el('span',null,'rpc-banner-text');t.append(el('i',null,'rpc-dot'),el('span',text));if(count)t.append(el('b',count));
      b.append(t,el('span',go,'rpc-banner-go'));b.addEventListener('click',onClick);root.replaceChildren(b);
    };
    let items;
    try{const data=await api(c,'/api/reviewer/purchase-captures');items=data.items;if(!Array.isArray(items)||!items.every(i=>itemValid(c,i)))throw new Error('invalid item');}
    catch(e){if(e.stale||!alive(c))return;show('구매캡처 내역을 불러오지 못했어요','','다시 조회','warn',()=>banner(opts));return;}
    if(!alive(c))return;
    if(!items.length){root.replaceChildren();return;}
    const need=items.filter(needsAction).length;
    const openSheet=()=>{if(homeBanner===c&&alive(c))global.ReviewerPurchaseCapture.open({...opts,orderSubmissionId:null,compact:true,onClosed:()=>{if(homeBanner===c&&alive(c))banner(opts);}});};
    if(need)show('구매캡처 보완 필요',need+'건','확인하기','need',openSheet);
    else show('구매캡처',items.length+'건 접수','보기','',openSheet);
  }
  global.ReviewerPurchaseCapture={
    banner:banner,
    mount:function(opts){dispose(reviewer);reviewer=context(opts,false,typeof opts.container==='string'?document.querySelector(opts.container):opts.container);shell(reviewer);return load(reviewer);},
    open:function(opts){dispose(reviewer);reviewer=modal(opts,false,opts&&opts.compact===true);const loading=load(reviewer);holdSheetUntil(reviewer,loading);return loading;},
    reset:function(){dispose(reviewer);reviewer=null;dispose(homeBanner);homeBanner=null;}
  };
  global.PurchaseCaptureStaff={open:function(opts){dispose(staff);staff=modal(opts,true);return load(staff);}};
})(window);
