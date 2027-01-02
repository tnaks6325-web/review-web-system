'use strict';
// 결정 567(B) — 리뷰어 홈 구매사진 목록은 주문마다 잠금 트랜잭션을 돌지 않고 한 번에 읽는다.
// 기준 = 종전 방식(주문마다 getForReviewer — 잠금 경로는 그대로다). 결과·순서·오류가 같아야 한다.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture,OWNER,SINGLE,BUNDLE,NODE_PG_PARSERS}=require('./helpers/purchaseCaptureIntegrationFixture');
const {createService}=require('../src/services/purchaseCaptureSelfService.service');
const {self,sub,U,STRANGER,ID_SQL,addOrder,addCampaign,addApplication,perOrder,outcome,listed,expected,ids,traced,native,nativeHarness}=require('./helpers/purchaseCaptureListHelpers');

const SUB_IDENTITY='55555555-5555-4555-8555-555555555555';
const SUB_CARD='66666666-6666-4666-8666-666666666666';
const OTHER_CARD='77777777-7777-4777-8777-777777777777';

// 번호를 거꾸로 매긴다 — 저장된 순서와 번호 순서가 달라야 정렬이 빠진 것이 드러난다(증빙 해시가 순서를 탄다).
async function addSupplement(h,orderId,n,channel='single'){
 await h.pg.query(`INSERT INTO purchase_capture_supplements(id,order_submission_id,channel,file_id,byte_sha256,mime_type,request_key,request_payload_hash,created_by)
  VALUES($6,$1,$2,$3,$4,'image/png',gen_random_uuid(),$4,$5)`,[orderId,channel,'extra-'+orderId+'-'+channel+'-'+n,'d'.repeat(64),OWNER,U(800-n-Number(orderId.slice(-2))*10)]);
}
async function addSession(h,orderId,status,failure,ago){
 await h.pg.query(`INSERT INTO purchase_submission_sessions(order_submission_id,token_hash,status,failure_code,updated_at)
  VALUES($1,'t',$2,$3,now()-($4||' minutes')::interval)`,[orderId,status,failure,String(ago)]);
}
async function addRequest(h,orderId,channel,status,{note='',hash}={}){
 const evidence=hash||(await h.core.getForReviewer({session:self,orderSubmissionId:orderId})).item.channels.find(c=>c.channel===channel).evidenceHash;
 await h.pg.query('INSERT INTO purchase_capture_check_requests(order_submission_id,channel,evidence_hash,status,note)VALUES($1,$2,$3,$4,$5)',[orderId,channel,evidence,status,note]);
}
// 한 리뷰어의 서로 다른 주문 전부(기본 2건 = 일반 SINGLE · 묶음 BUNDLE)
async function manyOrders(h){
 await h.pg.query("UPDATE reviewers SET sub_accounts=$1",[JSON.stringify([{name:'타계정',phone:'01099998888'}])]);
 await h.pg.query("INSERT INTO reviewer_identities VALUES($1,$2,2,'99998888','active')",[SUB_IDENTITY,OWNER]);
 await h.pg.query("INSERT INTO reviewer_identity_cards VALUES($1,$2,'99998888','active','sub'),($3,$2,'77776666','active','sub')",[SUB_CARD,OWNER,OTHER_CARD]);
 await h.pg.query("UPDATE order_submissions SET submitted_at=now()-interval '1 second' WHERE id=$1",[SINGLE]);
 await h.pg.query("UPDATE order_submissions SET submitted_at=now()-interval '2 seconds' WHERE id=$1",[BUNDLE]);
 // 원본 사진 행의 저장 순서를 정렬 순서와 어긋나게 한다(다시 넣는다 — 제자리 갱신은 색인 순서가 그대로다)
 await h.pg.exec(`CREATE TEMP TABLE moved AS SELECT * FROM purchase_capture_artifacts WHERE role='primary';
  DELETE FROM purchase_capture_artifacts WHERE role='primary';
  INSERT INTO purchase_capture_artifacts SELECT * FROM moved; DROP TABLE moved;`);
 await addSupplement(h,BUNDLE,1,'naver');await addSupplement(h,BUNDLE,2,'coupang');
 await addRequest(h,BUNDLE,'naver','needs_photo',{note:'주문번호를 보여 주세요'});await addRequest(h,BUNDLE,'coupang','confirmed');

 await addOrder(h,1,{capture_file_id_2:'file-1b',capture2_uploaded_at:'2026-05-02T00:00:00Z'});await addSupplement(h,U(1),1);await addSupplement(h,U(1),2);
 await addOrder(h,2);await addRequest(h,U(2),'single','pending');
 await addOrder(h,3);await addRequest(h,U(3),'single','needs_photo',{note:'다시'});
 await addOrder(h,4);await addRequest(h,U(4),'single','confirmed');
 await addOrder(h,5);await addRequest(h,U(5),'single','confirmed',{hash:'옛-해시'});await addRequest(h,U(5),'single','pending');
 await addOrder(h,6,{capture_file_id:null});await addSession(h,U(6),'failed','DRIVE',1);
 await addOrder(h,7,{capture_file_id:null});await addSession(h,U(7),'uploading',null,1);
 await addOrder(h,8,{capture_file_id:null});
 await addOrder(h,9,{capture_file_id:null});await addSession(h,U(9),'failed','OLD',30);await addSession(h,U(9),'uploading',null,1);
 await addOrder(h,10,{closed:true});
 await addOrder(h,11);await h.pg.query("INSERT INTO trackb_tab_finished VALUES('local-sheet','탭11','',NULL)");
 await addOrder(h,12);await h.pg.query("INSERT INTO index_master_archive VALUES('local-sheet','탭12')");
 await addOrder(h,13,{config:false});
 await addOrder(h,14,{participant_identity_id:SUB_IDENTITY,phone:'01099998888'});
 await addOrder(h,15,{participant_identity_id:SUB_IDENTITY,participant_card_id:SUB_CARD,phone:'01099998888'});
 await addOrder(h,16,{participant_identity_id:SUB_IDENTITY,participant_card_id:OTHER_CARD,phone:'01099998888'});
 await addOrder(h,17,{phone:'01099998888'});
 await addCampaign(h,'c-thumb',{tab:'탭18',thumb:'https://shop-phinf.pstatic.net/18.jpg'});await addOrder(h,18);await addApplication(h,18,'c-thumb',U(18));
 await addCampaign(h,'c-nothumb',{tab:'탭19'});await addOrder(h,19);await addApplication(h,19,'c-nothumb',U(19));
 await addCampaign(h,'c-linked',{tab:'탭20',thumb:'https://shop-phinf.pstatic.net/20.jpg'});await addOrder(h,20);
 await addCampaign(h,'c-pseudo',{thumb:'https://shop-phinf.pstatic.net/21.jpg',sheet:''});
 await addOrder(h,21,{sheet_id:'campaign:c-pseudo',tab_name:'campaign:c-pseudo'});await addApplication(h,21,'c-pseudo',U(21));
 await addOrder(h,22,{sheet_id:'campaign:c-pseudo',tab_name:'campaign:c-pseudo',config:false});
 // 탭 이름이 바뀐 주문: gid 로 공고에 이어지고, 표시 설정은 공고 쪽 작업에만 있다
 await addCampaign(h,'c-gid',{tab:'새 이름',gid:'g23',title:''});await h.pg.query("INSERT INTO tab_configs VALUES('local-sheet','새 이름','g23','',false)");
 await addOrder(h,23,{tab:'옛 이름',gid:'g23',config:false});await addApplication(h,23,'c-gid',U(23));
 await addOrder(h,24,{minutes:60*24*30});await addRequest(h,U(24),'single','pending');
 await addOrder(h,25,{minutes:60*24*30});
 await addOrder(h,26,{mirror_status:'canceled'});
 await addOrder(h,27,{deleted_at:'2026-05-03T00:00:00Z'});
}

// 시험 DB 가 번호를 운영 드라이버처럼 주는지 — 이게 아니면 아래 비교들이 운영과 다른 것을 잰다
async function assertNodePgTypes(query){
 assert.deepEqual((await query('SELECT 1::int8 AS big,1::numeric AS dec,1::int4 AS num')).rows[0],{big:'1',dec:'1',num:1});
}

async function equalityScenario(h){
 await assertNodePgTypes((sql,params)=>h.pg.query(sql,params));
 await manyOrders(h);
 // 색인이 우연히 순서를 맞춰 주면 빠진 ORDER BY 가 안 드러난다
 await h.pg.query('SET enable_indexscan=off');await h.pg.query('SET enable_bitmapscan=off');
 for(const session of [self,sub])for(const limit of [undefined,1,2,3,7,100]){
  assert.deepEqual(await listed(h,session,limit),await expected(h,session,limit),session.loginKind+' limit '+limit);
 }
 const mine=await listed(h,self,100),theirs=await listed(h,sub,100);
 // 기준 자체가 빈 목록이 아닌지 — 종류별로 실제로 실렸다
 assert.deepEqual(ids(mine),[SINGLE,BUNDLE,...[1,2,3,4,5,6,7,8,9,14,15,16,17,18,19,20,21,22,23,24].map(U)]);
 assert.deepEqual(ids(theirs),[14,15,17].map(U),'타계정 = 자기 명의만 · 남의 주문은 건너뛴다');
 const item=n=>mine.ok.items.find(i=>i.orderSubmissionId===U(n));
 assert.deepEqual([6,7,8,9].map(n=>item(n).channels[0].saveState),['failed','uploading','unknown','uploading']);
 assert.deepEqual([2,3,4,5].map(n=>item(n).channels[0].reviewState),['pending','needs_photo','confirmed','pending']);
 assert.equal(item(18).thumbnailUrl,'https://shop-phinf.pstatic.net/18.jpg');
 assert.equal(item(19).thumbnailUrl,null);
 assert.equal(item(20).thumbnailUrl,'https://shop-phinf.pstatic.net/20.jpg');
 assert.equal(item(22).thumbnailUrl,'https://shop-phinf.pstatic.net/21.jpg');
 assert.equal(item(23).displayName,'새 이름');
}

test('서로 다른 주문이 섞인 목록 = 주문마다 읽은 것과 같다(본인·타계정·페이지 크기)',async()=>{
 const h=await fixture();
 try{await equalityScenario(h);}finally{await h.pg.close();}
});

test('주문 수가 늘어도 조회 수가 늘지 않고, 잠금 없이 한 연결의 읽기 전용 스냅샷으로 읽는다',async()=>{
 const h=await fixture();
 try{
  await manyOrders(h);
  for(const session of [self,sub]){
   const a=traced(h);const big=await a.core.listForReviewer({session,limit:100});
   const sql=a.log.map(x=>x.sql);
   assert.deepEqual(a.counts(),{connected:1,released:1});
   assert.equal(sql.filter(s=>/FOR UPDATE|FOR SHARE|advisory/i.test(s)).length,0,'잠금 없음');
   assert.deepEqual(sql.filter(s=>/^(BEGIN|COMMIT|ROLLBACK)/.test(s)),['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY','COMMIT']);
   assert.equal(a.log.filter(x=>x.on==='pool'&&/order_submissions/.test(x.sql)&&!ID_SQL.test(x.sql)).length,0,'주문 행은 스냅샷 안에서만');
   assert.equal(sql.filter(s=>/FROM reviewer_identities i\b/.test(s)).length,session===sub?1:0,'참여 명의 확인은 한 번');
   assert.equal(sql.filter(s=>/FROM reviewers WHERE/.test(s)).length,1,'소유자 확인은 한 번');
   await h.pg.exec("CREATE TEMP TABLE keep AS SELECT * FROM order_submissions; UPDATE order_submissions SET deleted_at=now() WHERE id NOT IN ('"+SINGLE+"','"+U(14)+"')");
   const b=traced(h);const small=await b.core.listForReviewer({session,limit:100});
   assert.equal(big.items.length>small.items.length,true);
   assert.equal(a.log.length,b.log.length,session.loginKind+': 조회 수는 주문 수와 무관');
   await h.pg.exec('UPDATE order_submissions o SET deleted_at=k.deleted_at FROM keep k WHERE k.id=o.id; DROP TABLE keep');
  }
 }finally{await h.pg.close();}
});

test('잠금 경로(한 주문 보기·사진 추가)는 종전과 같은 잠금·같은 순서',async()=>{
 const h=await fixture();
 try{
  const t=traced(h);await t.core.getForReviewer({session:self,orderSubmissionId:BUNDLE});
  const locks=t.log.filter(x=>x.on==='client').map(x=>x.sql).filter(s=>/FOR UPDATE|pg_advisory_xact_lock|^BEGIN/.test(s))
   .map(s=>/^BEGIN/.test(s)?s:/advisory/.test(s)?'advisory':/FROM (\w+)[\s\S]*FOR UPDATE/.exec(s)[1]);
  assert.deepEqual(locks,['BEGIN','advisory','advisory','order_submissions','order_purchase_channels','purchase_capture_artifacts'],'동시진행 공고 잠금 → 주문 사진 잠금 → 행 잠금');
 }finally{await h.pg.close();}
});

const identityOf=(h,id,identity)=>h.pg.query('UPDATE order_submissions SET participant_identity_id=$2 WHERE id=$1',[id,identity]);
async function campaignOrder(h,{campaign={},app={},appId=50}={}){
 await addCampaign(h,'c-bad',{tab:'탭50',...campaign});await addOrder(h,50,{minutes:0});await addApplication(h,appId,'c-bad',U(50),app);
}
const BROKEN=[
 ['명의 소유자 불일치',409,async h=>{await h.pg.query("INSERT INTO reviewer_identities VALUES($1,$2,9,'11112222','active')",[U(900),STRANGER]);await identityOf(h,SINGLE,U(900));},SINGLE],
 ['명의 기록 없음',409,h=>identityOf(h,SINGLE,U(901)),SINGLE],
 ['카드 없음',409,h=>h.pg.query('UPDATE order_submissions SET participant_card_id=$2 WHERE id=$1',[SINGLE,U(902)]),SINGLE],
 ['카드 소유자 불일치',409,async h=>{await h.pg.query("INSERT INTO reviewer_identity_cards VALUES($1,$2,'11112222','active','sub')",[U(903),STRANGER]);await h.pg.query('UPDATE order_submissions SET participant_card_id=$2 WHERE id=$1',[SINGLE,U(903)]);},SINGLE],
 ['참여 소유자 불일치',409,h=>campaignOrder(h,{app:{owner:STRANGER}}),U(50)],
 ['참여가 다른 주문을 가리킴',409,async h=>{await campaignOrder(h);await h.pg.query('UPDATE campaign_applications SET order_submission_id=$1 WHERE id=50',[U(904)]);},U(50)],
 ['작업 연결 불일치',409,h=>campaignOrder(h,{campaign:{tab:'다른 탭'}}),U(50)],
 ['구매처 기록 빠짐',409,h=>h.pg.query("DELETE FROM order_purchase_channels WHERE channel='naver'"),BUNDLE],
 ['가리키는 참여가 없음',503,h=>h.pg.query('UPDATE order_submissions SET campaign_application_id=999 WHERE id=$1',[SINGLE]),SINGLE],
 ['참여에 공고가 없음',503,async h=>{await campaignOrder(h);await h.pg.query('UPDATE campaign_applications SET campaign_id=NULL WHERE id=50');},U(50)],
 ['공고가 지워짐',503,async h=>{await campaignOrder(h);await h.pg.query("DELETE FROM recruit_campaigns WHERE id='c-bad'");},U(50)],
 ['묶음 공고가 더는 동시진행이 아님',503,h=>h.pg.query("UPDATE recruit_campaigns SET channel='네이버' WHERE id='local-campaign'"),BUNDLE],
 ['묶음 참여 둘이 다른 공고',503,async h=>{await addCampaign(h,'c-two',{tab:'묶음 시험',channel:'네이버+쿠팡'});await addApplication(h,51,'c-two',BUNDLE);},BUNDLE],
];
// 결정 569: 잘못된 주문은 그것만 빠진다. 남는 것이 없을 때만 종전과 같은 오류를 낸다(빈 목록이 "주문 없음"처럼 보이지 않게).
test('잘못된 주문 하나 = 그 주문만 빠지고, 남는 것이 없으면 종전과 같은 코드·상태로 실패 · 연결을 돌려준다',async()=>{
 for(const [name,status,breakIt,bad]of BROKEN){
  const h=await fixture();
  try{
   await breakIt(h);
   const single=await outcome(()=>h.core.getForReviewer({session:self,orderSubmissionId:bad}));
   assert.equal(single.status,status,name+': '+JSON.stringify(single));
   const some=await listed(h,self);
   const rest=[SINGLE,BUNDLE].filter(id=>id!==bad);
   assert.equal(some.ok.hasMore,true,name);
   assert.deepEqual(ids(some).sort(),rest.sort(),name);
   await h.pg.query('UPDATE order_submissions SET deleted_at=now() WHERE id<>$1',[bad]);
   assert.deepEqual(await listed(h,self),single,name);
   const t=traced(h);await assert.rejects(t.core.listForReviewer({session:self}));
   assert.deepEqual(t.counts(),{connected:1,released:1},name);
  }finally{await h.pg.close();}
 }
});

// 리뷰어가 낸 묶음 주문은 참여 확정(confirmHoldInTx)에서 campaign_application_id(bigint → 글자)도 채워진다.
// 결정 569 전에는 "1" 과 1 을 둘로 세어 거절했다.
test('묶음 주문에 두 참여 번호가 함께 있으면 한 참여로 센다 — 두 경로가 똑같이 답한다',async()=>{
 const h=await fixture();
 try{
  await h.pg.query('UPDATE order_submissions SET campaign_application_id=1 WHERE id=$1',[BUNDLE]);
  const want=await expected(h,self);assert.equal(want.ok?.items.length,2,JSON.stringify(want));
  assert.deepEqual(await listed(h,self),want);
 }finally{await h.pg.close();}
});

test('타계정: 이전 주문의 명의 불명은 실패 · 남의 주문이라도 참여 연결이 끊겼으면 종전처럼 실패',async()=>{
 for(const [name,status,breakIt]of [
  ['명의 불명',409,h=>h.pg.query("UPDATE order_submissions SET participant_identity_key_hash='h' WHERE id=$1",[SINGLE])],
  ['남의 주문의 끊긴 연결',503,h=>h.pg.query('UPDATE order_submissions SET campaign_application_id=999 WHERE id=$1',[SINGLE])],
 ]){
  const h=await fixture();
  try{
   await h.pg.query('UPDATE reviewers SET sub_accounts=$1',[JSON.stringify([{phone:'01099998888'}])]);
   await breakIt(h);
   const want=await expected(h,sub);assert.equal(want.status,status,name+': '+JSON.stringify(want));
   assert.deepEqual(await listed(h,sub),want,name);
  }finally{await h.pg.close();}
 }
});

test('페이지를 다 채운 뒤의 잘못된 주문은 오류를 내지 않는다',async()=>{
 const h=await fixture();
 try{
  await addOrder(h,60,{minutes:5});await identityOf(h,U(60),U(905));
  const first=await listed(h,self,1);
  assert.deepEqual(first,await expected(h,self,1));assert.equal(first.ok.items.length,1);assert.equal(first.ok.hasMore,true);
  const second=await listed(h,self,2);
  assert.deepEqual([ids(second).sort(),second.ok.hasMore],[[SINGLE,BUNDLE].sort(),true],'결정 569: 빠진 주문이 있으면 더 있다고 알린다');
 }finally{await h.pg.close();}
});

test('id 조회 뒤에 사라진 주문 = 종전처럼 404',async()=>{
 const h=await fixture();
 try{
  const t=traced(h,{afterIdQuery:()=>h.pg.query('DELETE FROM order_submissions WHERE id=$1',[SINGLE])});
  await assert.rejects(t.core.listForReviewer({session:self}),e=>e.code==='CAPTURE_ORDER_NOT_FOUND'&&e.status===404);
  assert.deepEqual(t.counts(),{connected:1,released:1});
 }finally{await h.pg.close();}
});

test('읽기가 실패하면 되돌리고 연결을 돌려준 뒤 503',async()=>{
 const h=await fixture();
 try{
  await h.pg.exec('DROP TABLE purchase_capture_supplements');
  const t=traced(h);
  await assert.rejects(t.core.listForReviewer({session:self}),e=>e.code==='CAPTURE_UNAVAILABLE'&&e.status===503);
  assert.deepEqual(t.counts(),{connected:1,released:1});
  assert.deepEqual(t.log.slice(-2).map(x=>x.sql),['ROLLBACK','RELEASE CLIENT']);
 }finally{await h.pg.close();}
});

test('알고 둔 차이: 끊긴 역방향 참여 연결은 한 주문 보기만 막고 목록은 막지 않는다',async()=>{
 const h=await fixture();
 try{
  await h.pg.query("INSERT INTO campaign_applications VALUES(70,'없는 공고',$1,$2,NULL,NULL,'12345678','submitted')",[SINGLE,OWNER]);
  await assert.rejects(h.core.getForReviewer({session:self,orderSubmissionId:SINGLE}),e=>e.code==='CAPTURE_UNAVAILABLE');
  assert.deepEqual(ids(await listed(h,self)).sort(),[SINGLE,BUNDLE].sort());
 }finally{await h.pg.close();}
});

// 위 시험의 표는 손으로 만든 것이다 — 새 조회의 열 형·이름은 저장소 마이그레이션으로 만든 표에서 확인한다.
test('실제 마이그레이션 표: 목록 = 주문마다 읽은 것 · 색인 조회 다섯 가지가 실행된다',{timeout:90000},async()=>{
 const fs=require('node:fs'),path=require('node:path'),{PGlite}=require('@electric-sql/pglite');
 const pg=new PGlite({parsers:NODE_PG_PARSERS}),dir=path.join(__dirname,'../migrations');
 const strip=s=>s.replace(/CREATE EXTENSION[^;]*;/gi,'').replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi,'');
 try{
  for(const f of fs.readdirSync(dir).filter(n=>n.endsWith('.sql')).sort()){
   const sql=fs.readFileSync(path.join(dir,f),'utf8');
   try{await pg.exec(sql);}catch(_){try{await pg.exec(strip(sql));}catch(_e){/* 확장 없는 환경 */}}
  }
  const query=(s,p)=>pg.query(s,p),db={query,connect:async()=>({query,release(){}})};
  await assertNodePgTypes(query);
  // 목록이 읽어 온 행을 서로 잇는 열의 형. 여기가 바뀌면 purchaseCaptureListReader 의 그 비교를 다시 본다.
  const KEYS={
   order_submissions:{id:'uuid',campaign_application_id:'bigint',purchase_bundle_application_id:'integer',participant_identity_id:'uuid',participant_card_id:'uuid',owner_reviewer_id:'uuid',sheet_id:'text',tab_name:'text'},
   campaign_applications:{id:'integer',campaign_id:'text'},
   recruit_campaigns:{id:'text',linked_sheet_id:'text',linked_tab_name:'text'},
   tab_configs:{sheet_id:'text',tab_name:'text'},
   reviewer_identities:{id:'uuid'},reviewer_identity_cards:{id:'uuid'},
   order_purchase_channels:{order_submission_id:'uuid'},purchase_capture_supplements:{order_submission_id:'uuid'},
   purchase_submission_sessions:{order_submission_id:'uuid'},purchase_capture_artifacts:{order_submission_id:'uuid'},
   purchase_capture_check_requests:{order_submission_id:'uuid'},
  };
  const columns=(await pg.query('SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_name=ANY($1::text[])',[Object.keys(KEYS)])).rows;
  const actual=Object.fromEntries(Object.entries(KEYS).map(([table,cols])=>[table,Object.fromEntries(Object.keys(cols).map(col=>[col,columns.find(c=>c.table_name===table&&c.column_name===col)?.data_type]))]));
  assert.deepEqual(actual,KEYS);
  await pg.query("INSERT INTO reviewers(id,name,phone)VALUES($1,'시험','01012345678')",[OWNER]);
  await pg.query("INSERT INTO recruit_campaigns(id,title,linked_sheet_id,linked_tab_name)VALUES('c','공고','s','탭')");
  for(const id of [SINGLE,BUNDLE])await pg.query("INSERT INTO order_submissions(id,owner_reviewer_id,sheet_id,tab_name,mirror_status,capture_file_id)VALUES($1,$2,'s','탭','written','f')",[id,OWNER]);
  const app=(await pg.query("INSERT INTO campaign_applications(campaign_id,applicant_name,applicant_phone,owner_reviewer_id,order_submission_id)VALUES('c','시험','01012345678',$1,$2)RETURNING id",[OWNER,SINGLE])).rows[0].id;
  await pg.query('UPDATE order_submissions SET campaign_application_id=$2 WHERE id=$1',[SINGLE,app]);
  await pg.query("INSERT INTO tab_configs(sheet_id,tab_name)VALUES('s','탭')");
  const core=createService({db,drive:{}}),h={db,core};
  const list=await core.listForReviewer({session:self});
  assert.deepEqual(list,await perOrder(h,self));assert.equal(list.items.length,2);
  const lifecycle=require('../src/services/dualChannelLifecycle.service');
  await pg.query("INSERT INTO payment_batches(id,bank)VALUES($1,'kbank')",[U(990)]);
  for(const target of [{orderSubmissionId:SINGLE},{applicationId:String(app)},{batchId:U(990)}])await lifecycle.discoverDualScope(db,[target]);
 }finally{await pg.close();}
});

test('native PostgreSQL: 같은 결과',{skip:!native,timeout:120000},()=>nativeHarness(equalityScenario));
test('native PostgreSQL: 다른 거래가 주문을 잠그고 있어도 목록은 답한다',{skip:!native,timeout:120000},()=>nativeHarness(async(h,cluster)=>{
 const holder=await cluster.pool.connect();
 try{
  await holder.query('BEGIN');
  await holder.query('SELECT * FROM order_submissions FOR UPDATE');
  await holder.query('SELECT * FROM purchase_capture_artifacts FOR UPDATE');
  await holder.query("SELECT pg_advisory_xact_lock(hashtext('purchase_capture:'||id::text)) FROM order_submissions");
  let timer;
  try{
   const list=await Promise.race([h.core.listForReviewer({session:self}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('목록이 잠금을 기다렸다')),3000);})]);
   assert.equal(list.items.length,2);
  }finally{clearTimeout(timer);}
 }finally{await holder.query('ROLLBACK');holder.release();}
}));
