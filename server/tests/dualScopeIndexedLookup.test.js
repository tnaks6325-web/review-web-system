'use strict';
// 결정 567(A) — 동시진행 연결 조회는 열 자체의 형(uuid·int)으로 비교해 인덱스를 탄다.
// 종전 `id::text = $1` 과 어떤 입력에도 같은 행이어야 한다: 표준 표기가 아니면 형 변환 오류도, 새로 맞는 값도 없다.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const svc=require('../src/services/dualChannelLifecycle.service');

const ORDER='abcdef12-3456-4abc-8def-abcdefabcdef';
const BATCH='fedcba98-7654-4cba-9fed-fedcbafedcba';
const OTHER='11111111-2222-4333-8444-555555555555';
// 종전 SQL(글자 비교) — 새 조회가 내놓는 행의 기준
const OLD={
 application:'SELECT to_jsonb(a) AS application FROM campaign_applications a WHERE a.id::text = $1',
 order:'SELECT to_jsonb(o) AS submission FROM order_submissions o WHERE o.id::text = $1',
 reverse:'SELECT id FROM campaign_applications WHERE order_submission_id::text = $1 ORDER BY id',
 batch:'SELECT id FROM payment_batches WHERE id::text = $1',
 items:'SELECT to_jsonb(i) AS item FROM payment_batch_items i WHERE i.batch_id::text = $1 ORDER BY i.id',
};
const kindOf=sql=>/payment_batch_items/.test(sql)?'items':/FROM payment_batches/.test(sql)?'batch'
 :/SELECT id FROM campaign_applications/.test(sql)?'reverse':/FROM campaign_applications a/.test(sql)?'application'
 :/FROM order_submissions o/.test(sql)?'order':/FROM recruit_campaigns/.test(sql)?'campaign':'other';

async function schema(pg){
 await pg.exec(`
 CREATE TABLE recruit_campaigns(id text PRIMARY KEY,channel text,channel_custom text,work_detail jsonb,options jsonb,source_work_order_id text,linked_sheet_id text,linked_tab_name text,linked_tab_gid text);
 CREATE TABLE campaign_applications(id integer PRIMARY KEY,campaign_id text,order_submission_id uuid);
 CREATE INDEX idx_campaign_apps_order_submission ON campaign_applications(order_submission_id) WHERE order_submission_id IS NOT NULL;
 CREATE TABLE order_submissions(id uuid PRIMARY KEY,campaign_application_id integer,purchase_bundle_application_id integer,purchase_bundle_version integer,purchase_bundle_hash text,sheet_id text,tab_name text,gid text);
 CREATE TABLE payment_batches(id uuid PRIMARY KEY);
 CREATE TABLE payment_batch_items(id uuid PRIMARY KEY,batch_id uuid,order_submission_id uuid,sheet_id text,tab_name text);
 CREATE INDEX idx_payment_items_batch ON payment_batch_items(batch_id);
 INSERT INTO recruit_campaigns VALUES('c','네이버','','{}','[]',NULL,'s','t','g');`);
 for(const id of [0,7,-3,2147483647])await pg.query('INSERT INTO campaign_applications VALUES($1,\'c\',NULL)',[id]);
 await pg.query('INSERT INTO campaign_applications VALUES(8,\'c\',$1),(9,\'c\',$1)',[ORDER]);
 await pg.query("INSERT INTO order_submissions(id,campaign_application_id,sheet_id,tab_name,gid) VALUES($1,7,'s','t','g')",[ORDER]);
 await pg.query('INSERT INTO payment_batches VALUES($1)',[BATCH]);
 await pg.query("INSERT INTO payment_batch_items VALUES($1,$2,$3,'s','t')",[OTHER,BATCH,ORDER]);
}
function recorder(pg){
 const calls=[];
 return {calls,db:{query:async(sql,params)=>{const call={sql,params,kind:kindOf(sql)};calls.push(call);call.rows=(await pg.query(sql,params)).rows;return {rows:call.rows};}}};
}
const uuidInputs=U=>[U,U.toUpperCase(),'{'+U+'}',U.replace(/-/g,''),' '+U,U+' ',U+'\n',U.slice(0,-1),U+'0',OTHER,
 '007','7','abc','null','NULL','undefined','99999999999999999999','zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz',"' OR 1=1 --"];
const intInputs=['7','8','0','-3','2147483647','007','07','+7',' 7','7 ','7\n','7.0','7e0','0x7','-0','-03',
 '2147483648','-2147483649','99999999999999999999','null','NULL','undefined','abc',ORDER];
const CASES=[
 ['applicationId','application',intInputs],
 ['orderSubmissionId','order',uuidInputs(ORDER)],
 ['batchId','batch',uuidInputs(BATCH)],
];

async function assertSameAsOld(pg){
 for(const [target,kind,inputs] of CASES)for(const input of inputs){
  const {calls,db}=recorder(pg),label=target+' '+JSON.stringify(input);
  const oldRows=(await pg.query(OLD[kind],[input])).rows;
  let error=null;
  try{await svc.discoverDualScope(db,[{[target]:input}]);}catch(e){error=e;}
  assert.equal(calls[0].kind,kind,label);
  assert.deepEqual(calls[0].rows,oldRows,'같은 행: '+label);
  assert.equal(error?.code??null,oldRows.length===1?null:'dual_scope_changed_retry','같은 오류: '+label+' '+(error&&error.message));
  if(!oldRows.length){assert.equal(calls.length,1,'못 찾으면 거기서 끝: '+label);continue;}
  // 뒤따르는 조회(역방향 참여·회차 항목)도 종전과 같은 행
  for(const call of calls.slice(1))if(call.kind==='reverse')assert.deepEqual(call.rows,(await pg.query(OLD.reverse,[ORDER])).rows,label);
  else if(call.kind==='items')assert.deepEqual(call.rows,(await pg.query(OLD.items,[input])).rows,label);
 }
}

test('어떤 id 입력에도 종전 글자 비교와 같은 행·같은 오류(형 변환 오류 없음)',async()=>{
 const pg=new PGlite();
 try{
  await schema(pg);await assertSameAsOld(pg);
  const {calls,db}=recorder(pg);
  await svc.discoverDualScope(db,[{orderSubmissionId:ORDER}]);
  assert.deepEqual(calls.map(c=>c.kind),['order','application','campaign','reverse','application','campaign','application','campaign','campaign'],'조회 순서·개수 종전과 같다');
  assert.deepEqual(calls.find(c=>c.kind==='reverse').rows,[{id:8},{id:9}]);
 }finally{await pg.close();}
});

test('다섯 조회 모두 인덱스를 탈 수 있다(종전 글자 비교는 못 탄다)',async()=>{
 const pg=new PGlite();
 try{
  await schema(pg);
  const {calls,db}=recorder(pg);
  await svc.discoverDualScope(db,[{batchId:BATCH}]);
  await pg.exec('SET enable_seqscan = off');
  const plan=async(sql,params)=>(await pg.query('EXPLAIN '+sql,params)).rows.map(r=>r['QUERY PLAN']).join('\n');
  for(const kind of ['batch','items','order','application','reverse']){
   const call=calls.find(c=>c.kind===kind);assert.ok(call,kind+' 조회가 있어야 한다');
   const text=await plan(call.sql,call.params);
   // 색인을 "조건으로" 써야 한다 — 글자 비교는 색인을 통째로 훑고 Filter 하거나 표를 훑는다
   assert.match(text,/Index Cond/,kind+'\n'+text);
   assert.doesNotMatch(text,/Seq Scan on (order_submissions|campaign_applications|payment_batch)/,kind+'\n'+text);
   assert.doesNotMatch(await plan(OLD[kind],[kind==='application'?'7':kind==='batch'||kind==='items'?BATCH:ORDER]),/Index Cond/,'검사가 글자 비교를 가려내야 한다: '+kind);
  }
 }finally{await pg.close();}
});

test('native PostgreSQL: 같은 행·같은 오류',{skip:process.env.CAPTURE_NATIVE_PG_TEST!=='1',timeout:120000},async()=>{
 const {startNativeCaptureDatabase}=require('./helpers/captureNativePgFixture');
 const cluster=await startNativeCaptureDatabase();
 try{
  const pg={query:(...a)=>cluster.pool.query(...a),exec:sql=>cluster.pool.query(sql)};
  await schema(pg);await assertSameAsOld(pg);
 }finally{await cluster.close();}
});
