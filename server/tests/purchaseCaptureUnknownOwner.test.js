'use strict';
// 결정 568 ①②③ — "모름"을 "남"으로 보지 않는다: 빈 참여 소유자 · 참여 카드와 주문 카드가 다름 · 참여 번호 둘.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BUNDLE}=require('./helpers/purchaseCaptureIntegrationFixture');
const {self,sub,U,STRANGER,addApplication,listed,ids,traced,STAFF,CARD_A,CARD_B,CARD_X,CARD_MISSING,CARD_SUB,CARD_SELF,CARD_ELSE,
 addCard,subAccount,joined,photoInput,assertOpen,scenario,acceptedScenario,native,nativeHarness}=require('./helpers/purchaseCaptureListHelpers');

const setApp=(h,appId,column,value)=>h.pg.query(`UPDATE campaign_applications SET ${column}=$2 WHERE id=$1`,[appId,value]);
const staffRequest=async(h,id,channel)=>(await h.pg.query("INSERT INTO purchase_capture_check_requests(order_submission_id,channel,evidence_hash)VALUES($1,$2,'h')RETURNING id",[id,channel])).rows[0].id;
// 보기·사진 추가·확인 요청·직원 열기·직원 판정이 같은 이유로 막히고, 목록에는 없다.
async function assertBlocked(h,session,id,{code='CAPTURE_AFFINITY_CHANGED',status=409,channel='single',listedAs,staff=true}={}){
 const same=e=>e.code===code&&e.status===status;
 await assert.rejects(h.core.getForReviewer({session,orderSubmissionId:id}),same,'보기');
 const uploaded=h.getUploaded();
 await assert.rejects(h.core.addSupplement(photoInput(session,id,channel,'h')),same,'사진 추가');
 assert.equal(h.getUploaded(),uploaded,'막힌 주문은 올리지 않는다');
 await assert.rejects(h.checks.requestCheck({session,orderSubmissionId:id,channel,expectedEvidenceHash:'h',note:''}),same,'확인 요청');
 const list=await h.core.listForReviewer({session,limit:100});
 assert.equal(ids({ok:list}).includes(id),false,'목록');
 assert.equal(list.hasMore,listedAs!=='forbidden','더 있음 표시');
 if(!staff)return;
 const requestId=await staffRequest(h,id,channel);
 await assert.rejects(h.checks.getForStaff({actor:STAFF,requestId}),same,'직원 열기');
 await assert.rejects(h.checks.decideForStaff({actor:STAFF,requestId,decision:'confirmed',note:'',expectedEvidenceHash:'h'}),same,'직원 판정');
}

// ① 참여의 소유자가 비어 있음
scenario('참여 소유자가 비어 있어도 그 참여가 이 주문을 가리키면 열린다(본인·타계정·묶음)',async h=>{
 await subAccount(h);
 const mine=await joined(h,30,{app:{owner:null}}),theirs=await joined(h,31,{app:{owner:null},phone:'01099998888'});
 await setApp(h,1,'owner_reviewer_id',null);
 await assertOpen(h,self,mine);await assertOpen(h,sub,theirs);await assertOpen(h,self,BUNDLE,'naver');
 assert.equal((await h.pg.query('SELECT count(*)::int AS n FROM campaign_applications WHERE owner_reviewer_id IS NOT NULL')).rows[0].n,0,'참여에 소유자를 쓰지 않는다(결정 221)');
});
for(const [name,breakIt]of [
 ['되돌아오는 연결이 없음',h=>setApp(h,30,'order_submission_id',null)],
 ['참여가 다른 주문을 가리킴',h=>setApp(h,30,'order_submission_id',U(999))],
 ['참여 명의가 다름',h=>setApp(h,30,'participant_identity_id',U(998))],
])scenario('참여 소유자가 비어 있고 '+name+' = 여전히 막힘',async h=>{
 const id=await joined(h,30,{app:{owner:null}});await breakIt(h);
 await assertBlocked(h,self,id);
});
scenario('참여 소유자가 다른 사람으로 적혀 있으면 되돌아오는 연결이 있어도 막힘',async h=>{
 await assertBlocked(h,self,await joined(h,30,{app:{owner:STRANGER}}));
});
scenario('주문 소유자가 남이면 참여 소유자가 비어 있어도 로그인 확인에서 먼저 막힘',async h=>{
 const id=await joined(h,30,{app:{owner:null},owner_reviewer_id:STRANGER});
 await assert.rejects(h.core.getForReviewer({session:self,orderSubmissionId:id}),e=>e.code==='CAPTURE_FORBIDDEN'&&e.status===403);
 await assert.rejects(h.core.addSupplement(photoInput(self,id,'single','h')),e=>e.code==='CAPTURE_FORBIDDEN');
 assert.equal(ids(await listed(h,self)).includes(id),false);
});
scenario('주문·참여 소유자가 둘 다 없는 옛 주문의 직원 보기는 종전 그대로',async h=>{
 const id=await joined(h,30,{app:{owner:null},owner_reviewer_id:null});await setApp(h,30,'order_submission_id',null);
 assert.equal((await h.checks.getForStaff({actor:STAFF,requestId:await staffRequest(h,id,'single')})).item.orderSubmissionId,id);
 await assert.rejects(h.core.getForReviewer({session:self,orderSubmissionId:id}),e=>e.code==='CAPTURE_OWNERSHIP_UNKNOWN');
});
scenario('타계정은 참여 소유자가 비어 있다고 남의 명의 주문을 보지 못한다',async h=>{
 await subAccount(h);await joined(h,31,{phone:'01099998888'});
 const other=await joined(h,30,{app:{owner:null}});
 await assertBlocked(h,sub,other,{code:'CAPTURE_FORBIDDEN',status:403,listedAs:'forbidden',staff:false});
});

// ② 참여의 카드가 주문의 카드와 다름
scenario('참여 카드가 주문 카드와 달라도 둘 다 주문 소유자의 카드면 주문 카드로 열린다(전화 뒤 8자리가 달라도)',async h=>{
 await addCard(h,CARD_A);await addCard(h,CARD_B);await addCard(h,CARD_ELSE,{phone8:'55556666'});
 for(const [n,card]of [[30,CARD_B],[31,CARD_ELSE]]){
  const id=await joined(h,n,{app:{card},participant_card_id:CARD_A});
  await assertOpen(h,self,id);
 }
});
for(const [name,orderCard,appCard]of [
 ['주문에 카드가 없음',null,CARD_B],
 ['참여 카드 기록이 없음',CARD_A,CARD_MISSING],
 ['참여 카드가 남의 것',CARD_A,CARD_X],
 ['주문 카드 기록이 없음',CARD_MISSING,CARD_B],
 ['주문 카드가 남의 것',CARD_X,CARD_B],
])scenario('카드가 다른데 '+name+' = 여전히 막힘',async h=>{
 await addCard(h,CARD_A);await addCard(h,CARD_B);await addCard(h,CARD_X,{owner:STRANGER});
 await assertBlocked(h,self,await joined(h,30,{app:{card:appCard},participant_card_id:orderCard}));
});
scenario('타계정의 명의 확인은 주문의 카드로만 한다',async h=>{
 await subAccount(h);
 await addCard(h,CARD_SUB,{phone8:'99998888'});await addCard(h,CARD_SELF);
 // 주문 카드 = 타계정, 참여 카드 = 본인 → 타계정 것
 const mine=await joined(h,30,{app:{card:CARD_SELF},participant_card_id:CARD_SUB,phone:'01099998888'});
 await assertOpen(h,sub,mine);
 // 주문 카드 = 본인, 참여 카드 = 타계정 → 타계정에게는 남의 명의
 const other=await joined(h,31,{app:{card:CARD_SUB},participant_card_id:CARD_SELF,phone:'01099998888'});
 await assert.rejects(h.core.getForReviewer({session:sub,orderSubmissionId:other}),e=>e.code==='CAPTURE_FORBIDDEN'&&e.status===403);
 await assert.rejects(h.core.addSupplement(photoInput(sub,other,'single','h')),e=>e.code==='CAPTURE_FORBIDDEN');
 const list=await h.core.listForReviewer({session:sub,limit:100});
 assert.deepEqual([ids({ok:list}),list.hasMore],[[mine],false]);
 await assertOpen(h,self,other);
});
scenario('참여 카드는 주문 카드와 다를 때만 더 읽는다',async h=>{
 await addCard(h,CARD_A);await addCard(h,CARD_B);
 for(const [n,card,reads]of [[30,CARD_A,1],[31,null,1],[32,CARD_B,2]]){
  const id=await joined(h,n,{app:{card},participant_card_id:CARD_A});
  const t=traced(h);await t.core.getForReviewer({session:self,orderSubmissionId:id});
  assert.equal(t.log.filter(x=>/FROM reviewer_identity_cards/.test(x.sql)).length,reads,'참여 카드 '+card);
 }
 const t=traced(h);await t.core.listForReviewer({session:self});
 assert.equal(t.log.filter(x=>/FROM reviewer_identity_cards/.test(x.sql)).length,1,'목록은 한 번에');
});

// ③ 같은 참여 번호가 글자와 숫자로
scenario('묶음 주문의 두 칸이 같은 참여면 사진 추가·직원 확인까지 된다',async h=>{
 await h.pg.query('UPDATE order_submissions SET campaign_application_id=1 WHERE id=$1',[BUNDLE]);
 await assertOpen(h,self,BUNDLE,'coupang');
});
for(const [name,badApp]of [['구매양식 쪽 참여',2],['묶음 쪽 참여',1]])scenario('두 칸이 서로 다른 참여면 둘 다 본다 — '+name+'가 남의 것이면 막힘',async h=>{
 await addApplication(h,2,'local-campaign',BUNDLE);
 await setApp(h,badApp,'owner_reviewer_id',STRANGER);
 await assertBlocked(h,self,BUNDLE,{channel:'naver'});
});
scenario('두 칸 중 하나가 없는 참여를 가리키면 막힘',async h=>{
 await h.pg.query('UPDATE order_submissions SET campaign_application_id=999 WHERE id=$1',[BUNDLE]);
 await assertBlocked(h,self,BUNDLE,{code:'CAPTURE_UNAVAILABLE',status:503,channel:'naver'});
});

test('native PostgreSQL: 빠진 소유자·다른 카드·두 참여 번호',{skip:!native,timeout:120000},()=>nativeHarness(acceptedScenario));
