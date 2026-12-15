/**
 * 페이지 안에서 도는 코드(문자열) — 2026-12-14 실측 시험(12링크 × 2회 · 22/22 성공)의 extract.js 를 그대로 옮기고,
 * 미리보기 위치(본문 글자가 카드의 몇 % 지점인가) 한 값만 더했다.
 * 이 문자열은 `page.evaluate` 로 실행된다 — 바깥 변수를 쓰지 않는다.
 */
export const PAGE_SCRIPT = String.raw`
function extractCard(rid){
  var card=document.getElementById(rid);
  var og=(document.querySelector('meta[property="og:title"]')||{}).content||'';
  var out={reviewId:rid,found:!!card,ogTitle:og,title:document.title};
  var mm=og.match(/님의\s+(.+?)\s+리뷰$/); out.storeFromTitle=mm?mm[1]:null;
  if(!card) return out;
  var t=card.innerText||'';
  out.cardTextLen=t.length;
  var lines=t.split('\n').map(function(s){return s.trim()}).filter(Boolean);
  out.store=lines[0]||null;
  var m;
  m=t.match(/별점\s*\n?\s*([0-5](?:\.\d)?)/); out.rating=m?m[1]:null;
  m=t.match(/방문일\s*\n\s*([^\n]+)\n\s*([^\n]+)/); out.visitDate=m?m[1]:null; out.visitDateLong=m?m[2]:null;
  m=t.match(/(\d+)번째 방문/); out.visitNth=m?m[1]:null;
  m=t.match(/인증 수단\s*\n\s*([^\n]+)/); out.verifyMethod=m?m[1]:null;
  m=t.match(/조회수\s*\n\s*([\d,]+)/); out.views=m?m[1]:null;
  var body=card.querySelector('[data-pui-click-code$="rvshowmore"]');
  out.body=body?(body.innerText||body.textContent).trim():null;
  out.photoCount=card.querySelectorAll('img').length;
  return out;
}
function hideOverlays(rid){
  var card=document.getElementById(rid); var n=0;
  var all=document.querySelectorAll('body *');
  for(var i=0;i<all.length;i++){var e=all[i];
    if(e.contains(card)||card.contains(e)) continue;
    var p=getComputedStyle(e).position;
    if(p==='fixed'||p==='sticky'){e.style.setProperty('visibility','hidden','important');n++;}
  }
  var ad=card.querySelector('#review_feed_top_ad'); if(ad){ad.style.setProperty('display','none','important');n++;}
  return n;
}
function cardClip(rid){
  var card=document.getElementById(rid); var top=1e9,bot=0;
  Array.prototype.forEach.call(card.children,function(c){
    var r=c.getBoundingClientRect(); if(r.height<2) return;
    top=Math.min(top,r.top+scrollY); bot=Math.max(bot,r.bottom+scrollY);});
  var body=card.querySelector('[data-pui-click-code$="rvshowmore"]');
  var textTop=null;
  if(body){ var br=body.getBoundingClientRect(); textTop=(br.top+scrollY-top)/Math.max(1,(bot-top)); }
  // 미리보기는 매장 이름 줄에서 시작한다(위쪽 큰 사진 칸은 건너뛴다 — 매장 이름이 반려 근거라 잘리면 안 된다). 못 찾으면 본문 글자 위치 그대로.
  try{
    var t0=(card.innerText||'').split('\n').map(function(x){return x.trim()}).filter(Boolean)[0]||'';
    if(t0){
      var w=document.createTreeWalker(card,NodeFilter.SHOW_TEXT,null); var nd, hit=null;
      while((nd=w.nextNode())){ if(nd.nodeValue.trim()===t0){ hit=nd; break; } }
      if(hit){ var rg=document.createRange(); rg.selectNodeContents(hit); var rr=rg.getBoundingClientRect();
        if(rr.height>0){ var st=(rr.top+scrollY-top)/Math.max(1,(bot-top)); if(st>=0&&st<1&&(textTop==null||st<=textTop)) textTop=st; } }
    }
  }catch(e){}
  return {x:0,y:Math.round(top),width:document.documentElement.clientWidth,height:Math.round(bot-top),textTop:textTop};
}
function waitImages(rid,ms){
  var card=document.getElementById(rid);
  try{card.scrollIntoView({block:'start'});}catch(e){}
  return new Promise(function(res){
    var t0=Date.now();
    (function poll(){
      var imgs=card.querySelectorAll('img'), pending=0;
      for(var i=0;i<imgs.length;i++){ if(!(imgs[i].complete&&imgs[i].naturalWidth>1)) pending++; }
      if(!pending||Date.now()-t0>ms) return res(pending);
      setTimeout(poll,150);
    })();
  });
}
`;

/** 카드가 나타났는지 / 비공개 / 차단 — 한 번에 가려내는 식(0.25초마다 다시 본다). */
export const WATCH_SRC = String.raw`
(function(rid){
  var c=document.getElementById(rid);
  if(c&&c.getAttribute('role')==='listitem') return 'card';
  var t=document.body?(document.body.innerText||''):'';
  if(/비공개 설정된 리뷰어/.test(t)) return 'private';
  if(/캡차|자동입력|보안문자|접근이 제한|비정상적인 접근|일시적으로 제한|captcha/i.test(t.slice(0,3000))) return 'blocked';
  return false;
})
`;
