'use strict';
// 결정 568 ④ — 목록은 문제 주문만 뺀다 · 받는 세 경우가 한 목록에서 함께 열린다.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture,SINGLE,BUNDLE}=require('./helpers/purchaseCaptureIntegrationFixture');
const {self,sub,U,addOrder,listed,expected,ids,CARD_MISSING,subAccount,scenario,acceptedScenario}=require('./helpers/purchaseCaptureListHelpers');
const lifecycle=require('../src/services/dualChannelLifecycle.service');
const {logger}=require('../src/utils/logger');
const WARN='[purchase-capture] 목록에서 뺀 주문';

// ④ 목록에서 빼기
const warned=()=>logger.warn.mock.calls.map(c=>c.arguments);
const dropped=(...pairs)=>[[WARN,{orders:pairs.map(([orderSubmissionId,code])=>({orderSubmissionId,code}))}]];
async function sameAsViews(h,session,list){
 for(const item of list.items)assert.deepEqual(item,(await h.core.getForReviewer({session,orderSubmissionId:item.orderSubmissionId})).item);
}
const broken=(h,n,extra)=>addOrder(h,n,{campaign_application_id:9000+n,...extra});           // 끊긴 연결
const moved=(h,n,extra)=>addOrder(h,n,{participant_card_id:CARD_MISSING,...extra});          // 주문 명의 연결 불명
const unknown=(h,n,extra)=>addOrder(h,n,{participant_identity_key_hash:'h',phone:'01099998888',...extra}); // 타계정에게 명의 불명

scenario('뺀 주문이 없으면 기록도 없고 더 있음 표시도 없다',async h=>{
 const list=await h.core.listForReviewer({session:self});
 assert.equal(list.hasMore,false);assert.deepEqual(warned(),[]);
});
scenario('빠진 주문이 있으면 더 있음 + 경고 한 번(주문 번호와 이유 코드만)',async h=>{
 await broken(h,40,{minutes:1,recipient:'비밀이름',phone:'01055554444'});await moved(h,41,{minutes:2});
 const list=await h.core.listForReviewer({session:self});
 assert.deepEqual([ids({ok:list}).sort(),list.hasMore],[[SINGLE,BUNDLE].sort(),true]);
 assert.deepEqual(warned(),dropped([U(40),'dual_scope_changed_retry'],[U(41),'CAPTURE_AFFINITY_CHANGED']));
 await sameAsViews(h,self,list);
});
scenario('타계정: 명의 불명은 빼고 자기 주문은 보인다 · 남의 주문은 표시 없이 건너뛴다',async h=>{
 await subAccount(h);await addOrder(h,31,{phone:'01099998888'});
 const clean=await h.core.listForReviewer({session:sub});
 assert.deepEqual([ids({ok:clean}),clean.hasMore,warned()],[[U(31)],false,[]],'남의 주문(CAPTURE_FORBIDDEN)');
 await unknown(h,40);
 const list=await h.core.listForReviewer({session:sub});
 assert.deepEqual([ids({ok:list}),list.hasMore],[[U(31)],true]);
 assert.deepEqual(warned(),dropped([U(40),'CAPTURE_OWNERSHIP_UNKNOWN']));
 await assert.rejects(h.core.getForReviewer({session:sub,orderSubmissionId:U(40)}),e=>e.code==='CAPTURE_OWNERSHIP_UNKNOWN'&&e.status===409);
});
for(const [name,first,second,code,status,logged]of [
 ['끊긴 연결이 앞',broken,moved,'CAPTURE_UNAVAILABLE',503,['dual_scope_changed_retry','CAPTURE_AFFINITY_CHANGED']],
 ['명의 연결 불명이 앞',moved,broken,'CAPTURE_AFFINITY_CHANGED',409,['CAPTURE_AFFINITY_CHANGED','dual_scope_changed_retry']],
])scenario('보여 줄 것이 하나도 없으면 빈 목록이 아니라 맨 앞 오류 — '+name,async h=>{
 await h.pg.query('UPDATE order_submissions SET deleted_at=now() WHERE id=ANY($1::uuid[])',[[SINGLE,BUNDLE]]);
 await first(h,40,{minutes:1});await second(h,41,{minutes:2});
 await assert.rejects(h.core.listForReviewer({session:self}),e=>e.code===code&&e.status===status);
 assert.deepEqual(warned(),dropped([U(40),logged[0]],[U(41),logged[1]]));
});
scenario('남은 주문이 전부 종료된 것이어도 빈 목록 대신 오류',async h=>{
 await h.pg.query('UPDATE tab_configs SET is_closed=true');await moved(h,40);
 await assert.rejects(h.core.listForReviewer({session:self}),e=>e.code==='CAPTURE_AFFINITY_CHANGED');
});
for(const [name,error,code,status]of [
 ['예상 못 한 오류',()=>new Error('boom'),'CAPTURE_UNAVAILABLE',503],
 ['로그인 오류',()=>Object.assign(new Error('x'),{code:'REVIEWER_AUTH_INVALID',status:401}),'REVIEWER_AUTH_INVALID',401],
 ['조회 불가',()=>Object.assign(new Error('x'),{code:'CAPTURE_UNAVAILABLE',status:503}),'CAPTURE_UNAVAILABLE',503],
 ['본인 로그인의 권한 거절',()=>Object.assign(new Error('x'),{code:'CAPTURE_FORBIDDEN',status:403}),'CAPTURE_FORBIDDEN',403],
])scenario('빼지 않는 오류는 다른 주문이 있어도 목록 전체가 실패 — '+name,async(h,t)=>{
 t.mock.method(lifecycle,'assertOrderLinks',order=>{if(order.id===BUNDLE)throw error();});
 await assert.rejects(h.core.listForReviewer({session:self}),e=>e.code===code&&e.status===status);
});
scenario('뺀 주문은 페이지 자리를 차지하지 않는다 · 페이지를 채운 뒤의 주문은 판정하지 않는다',async h=>{
 await h.pg.query('UPDATE order_submissions SET deleted_at=now() WHERE id=ANY($1::uuid[])',[[SINGLE,BUNDLE]]);
 await moved(h,40,{minutes:1});await addOrder(h,41,{minutes:2});await addOrder(h,42,{minutes:3});await moved(h,43,{minutes:4});
 for(const [limit,want,logged]of [[1,[41],[40]],[2,[41,42],[40,43]],[100,[41,42],[40,43]]]){
  logger.warn.mock.resetCalls();
  const list=await h.core.listForReviewer({session:self,limit});
  assert.deepEqual([ids({ok:list}),list.hasMore],[want.map(U),true],'limit '+limit);
  assert.deepEqual(warned(),dropped(...logged.map(n=>[U(n),'CAPTURE_AFFINITY_CHANGED'])),'limit '+limit);
 }
 await h.pg.query('UPDATE order_submissions SET deleted_at=now() WHERE id=ANY($1::uuid[])',[[U(40)]]);
 logger.warn.mock.resetCalls();
 const first=await h.core.listForReviewer({session:self,limit:1});
 assert.deepEqual([ids({ok:first}),first.hasMore,warned()],[[U(41)],true,[]]);
});

test('빠진 소유자·다른 카드·두 참여 번호가 한 목록에서 함께 열린다',async()=>{
 const h=await fixture();
 try{
  await acceptedScenario(h);
  const list=await listed(h,self);
  assert.deepEqual(list,await expected(h,self));assert.equal(list.ok.items.length,4);
 }finally{await h.pg.close();}
});
