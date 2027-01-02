'use strict';
// 구매사진 목록 시험 3개(purchaseCaptureListBatch · UnknownOwner · ListSkip)가 함께 쓰는 준비물 — 결정 567·569.
// 시험 파일이 아니다(실행기는 tests/ 바로 아래 *.test.js 만 돈다).
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {fixture,OWNER,SINGLE,BUNDLE,IMAGE}=require('./purchaseCaptureIntegrationFixture');
const {createService}=require('../../src/services/purchaseCaptureSelfService.service');
const {logger}=require('../../src/utils/logger');

const self={ownerReviewerId:OWNER,loginKind:'self',loginPhone8:'12345678',loginName:'시험 리뷰어'};
const sub={ownerReviewerId:OWNER,loginKind:'sub',loginPhone8:'99998888',loginName:'타계정'};
const U=n=>'aaaaaaaa-0000-4000-8000-'+String(n).padStart(12,'0');
const STRANGER='22222222-2222-4222-8222-222222222222';
const ID_SQL=/FROM order_submissions os WHERE owner_reviewer_id=\$1/;

async function addOrder(h,n,{tab='탭'+n,config=true,closed=false,minutes=n,...cols}={}){
 const row={id:U(n),owner_reviewer_id:OWNER,sheet_id:'local-sheet',tab_name:tab,recipient:'명의'+n,phone:'01012345678',mirror_status:'written',
  capture_file_id:'file-'+n,capture_uploaded_at:'2026-05-01T00:00:00Z',submitted_at:new Date(Date.now()-minutes*60000).toISOString(),...cols};
 const keys=Object.keys(row);
 await h.pg.query(`INSERT INTO order_submissions(${keys})VALUES(${keys.map((_,i)=>'$'+(i+1))})`,keys.map(k=>row[k]));
 if(config)await h.pg.query("INSERT INTO tab_configs VALUES($1,$2,'',$3,$4)",[row.sheet_id,row.tab_name,'표시 '+n,closed]);
 return row.id;
}
async function addCampaign(h,id,{tab='',thumb='',gid='',title='공고 '+id,channel='네이버',sheet='local-sheet'}={}){
 await h.pg.query(`INSERT INTO recruit_campaigns(id,title,channel,work_detail,options,linked_sheet_id,linked_tab_name,linked_tab_gid,thumbnail_url)
  VALUES($1,$2,$3,'{}','[]',$4,$5,$6,$7)`,[id,title,channel,sheet,tab,gid,thumb]);
}
async function addApplication(h,id,campaignId,orderId,{owner=OWNER,identity=null,card=null}={}){
 await h.pg.query("INSERT INTO campaign_applications VALUES($1,$2,$3,$4,$5,$6,'12345678','submitted')",[id,campaignId,orderId,owner,identity,card]);
 await h.pg.query('UPDATE order_submissions SET campaign_application_id=$2 WHERE id=$1',[orderId,id]);
}

// 종전 목록 = 같은 id 조회 뒤 주문마다 getForReviewer
async function perOrder(h,session,limit=20){
 const pageSize=Math.max(1,Math.min(100,Math.trunc(Number(limit)||20))),scanLimit=Math.max(100,pageSize*4);
 const rows=(await h.db.query(`SELECT os.id FROM order_submissions os WHERE owner_reviewer_id=$1 AND deleted_at IS NULL
  AND mirror_status NOT IN ('canceled','cancelled') AND (submitted_at>now()-interval '14 days'
   OR EXISTS(SELECT 1 FROM purchase_capture_check_requests r WHERE r.order_submission_id=os.id
     AND (r.status IN ('pending','needs_photo') OR r.updated_at>now()-interval '14 days')))
  ORDER BY submitted_at DESC,id DESC LIMIT $2`,[session.ownerReviewerId,scanLimit+1])).rows;
 const items=[];
 for(const row of rows.slice(0,scanLimit)){
  let item;
  try{item=(await h.core.getForReviewer({session,orderSubmissionId:row.id})).item;}
  catch(e){if(session.loginKind==='sub'&&e.code==='CAPTURE_FORBIDDEN')continue;throw e;}
  if(item.channels.some(c=>c.capabilities.canAdd))items.push(item);
  if(items.length>pageSize)break;
 }
 return {items:items.slice(0,pageSize),hasMore:items.length>pageSize||rows.length>scanLimit};
}
const outcome=async run=>{try{return {ok:await run()};}catch(e){return {code:e.code,status:e.status,error:e.error};}};
const listed=(h,session,limit)=>outcome(()=>h.core.listForReviewer({session,limit}));
const expected=(h,session,limit)=>outcome(()=>perOrder(h,session,limit));
const ids=r=>r.ok.items.map(i=>i.orderSubmissionId);

function traced(h,{afterIdQuery}={}){
 const log=[];let connected=0,released=0;
 const db={
  query:async(sql,params)=>{log.push({sql,on:'pool'});const out=await h.db.query(sql,params);if(afterIdQuery&&ID_SQL.test(sql))await afterIdQuery();return out;},
  connect:async()=>{const client=await h.db.connect();connected++;return {query:(sql,params)=>{log.push({sql,on:'client'});return client.query(sql,params);},release:()=>{released++;log.push({sql:'RELEASE CLIENT',on:'client'});client.release();}};},
 };
 return {log,core:createService({db,drive:{}}),counts:()=>({connected,released})};
}

const STAFF={id:'local-staff',role:'staff',name:'직원'};
const CARD_A=U(911),CARD_B=U(912),CARD_X=U(913),CARD_MISSING=U(914),CARD_SUB=U(915),CARD_SELF=U(916),CARD_ELSE=U(917);
const addCard=(h,id,{owner=OWNER,phone8='12345678'}={})=>h.pg.query("INSERT INTO reviewer_identity_cards VALUES($1,$2,$3,'active','sub')",[id,owner,phone8]);
const subAccount=h=>h.pg.query('UPDATE reviewers SET sub_accounts=$1',[JSON.stringify([{name:'타계정',phone:'01099998888'}])]);

// 공고 참여로 낸 주문 하나(주문 번호 = 참여 번호 = n)
async function joined(h,n,{app={},...order}={}){
 await addCampaign(h,'c'+n,{tab:'탭'+n});await addOrder(h,n,order);await addApplication(h,n,'c'+n,U(n),app);return U(n);
}
const photoInput=(session,id,channel,evidenceHash)=>({session,orderSubmissionId:id,channel,imageBase64:IMAGE.toString('base64'),mimeType:'image/png',requestKey:randomUUID(),expectedEvidenceHash:evidenceHash,requestCheck:false});
const channelOf=(item,channel)=>item.channels.find(c=>c.channel===channel);

// 보기 = 목록 → 사진 추가 → 직원 확인 요청 → 직원 열기 → 직원 판정까지 전부 된다.
async function assertOpen(h,session,id,channel='single'){
 const view=(await h.core.getForReviewer({session,orderSubmissionId:id})).item;
 const list=await h.core.listForReviewer({session,limit:100});
 assert.deepEqual(list.items.find(i=>i.orderSubmissionId===id),view,'목록 = 한 주문 보기');
 assert.equal(list.hasMore,false);
 const added=await h.core.addSupplement(photoInput(session,id,channel,channelOf(view,channel).evidenceHash));
 assert.equal(channelOf(added.item,channel).photos.length,channelOf(view,channel).photos.length+1);
 const hash=channelOf(added.item,channel).evidenceHash;
 const asked=await h.checks.requestCheck({session,orderSubmissionId:id,channel,expectedEvidenceHash:hash,note:''});
 assert.equal(asked.created,true);
 assert.equal((await h.checks.getForStaff({actor:STAFF,requestId:asked.request.id})).item.orderSubmissionId,id);
 const decided=await h.checks.decideForStaff({actor:STAFF,requestId:asked.request.id,decision:'confirmed',note:'',expectedEvidenceHash:hash});
 assert.equal(decided.request.status,'confirmed');
}

const scenario=(name,run)=>test(name,async t=>{
 t.mock.method(logger,'warn',()=>{});
 const h=await fixture();
 try{await run(h,t);}finally{await h.pg.close();}
});

// 실제 PostgreSQL 에서도 같은 값(글자 bigint · 숫자 integer)으로 열리는지
async function acceptedScenario(h){
 await addCard(h,CARD_A);await addCard(h,CARD_B);
 const blank=await joined(h,30,{app:{owner:null}}),cards=await joined(h,31,{app:{card:CARD_B},participant_card_id:CARD_A});
 await h.pg.query('UPDATE order_submissions SET campaign_application_id=1 WHERE id=$1',[BUNDLE]);
 for(const [id,channel]of [[blank,'single'],[cards,'single'],[BUNDLE,'naver']])await assertOpen(h,self,id,channel);
}

const native=process.env.CAPTURE_NATIVE_PG_TEST==='1';
async function nativeHarness(run){
 const {startNativeCaptureDatabase}=require('./captureNativePgFixture');
 const cluster=await startNativeCaptureDatabase();
 try{
  const engine={query:(...a)=>cluster.pool.query(...a),exec:sql=>cluster.pool.query(sql),close:async()=>{}};
  await run(await fixture({engine,database:cluster.pool}),cluster);
 }finally{await cluster.close();}
}

module.exports={self,sub,U,STRANGER,ID_SQL,addOrder,addCampaign,addApplication,perOrder,outcome,listed,expected,ids,traced,STAFF,CARD_A,CARD_B,CARD_X,CARD_MISSING,CARD_SUB,CARD_SELF,CARD_ELSE,addCard,subAccount,joined,photoInput,channelOf,assertOpen,scenario,acceptedScenario,native,nativeHarness};
