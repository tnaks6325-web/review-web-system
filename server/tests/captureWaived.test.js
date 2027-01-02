'use strict';
/**
 * 결정 575 — 우리 장애(2027-01-02 07시 오픈 몰림)로 구매캡처를 잃은 주문은 리뷰어에게 다시 받지 않는다.
 * ★ 진짜 SQL 을 PGlite 에서 돌린다: migration 266 · 리뷰어 홈 두 목록 · 경고 감지 · 자동 해결.
 */
const {test,describe,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {fixture,OWNER,BUNDLE,IMAGE}=require('./helpers/purchaseCaptureIntegrationFixture');
const {captureWaivedSql,isCaptureWaived}=require('../src/utils/captureWaived');

const migration=name=>fs.readFileSync(path.resolve(__dirname,'../migrations',name),'utf8');
const MARK={reason:'rush_outage',decision:575,at:'2027-01-02T12:00:00Z'};
const U=n=>'bbbbbbbb-0000-4000-8000-'+String(n).padStart(12,'0');
const self={ownerReviewerId:OWNER,loginKind:'self',loginPhone8:'12345678',loginName:'시험 리뷰어'};
const RUSH='campaign:camp_c0bae94a6291';

/* 실제 표에 있고 공용 준비물에 없는 칸만 더한다. */
async function world(){
 const h=await fixture();
 await h.pg.exec(`
  ALTER TABLE order_submissions ADD COLUMN source text DEFAULT 'order_submit';
  ALTER TABLE tab_configs ADD COLUMN campaign_name text;
  CREATE TABLE app_settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());
  CREATE TABLE campaign_participants(order_submission_id uuid,sheet_id text,tab_name text,seq int,deleted_at timestamptz);
  CREATE TABLE review_index(sheet_id text,tab_name text,row_index int,is_submitted boolean);
  CREATE TABLE review_index_archive(sheet_id text,tab_name text,row_index int,is_submitted boolean);
 `);
 for(const m of ['062_reviewer_event_logs.sql','209_order_capture_flags.sql'])await h.pg.exec(migration(m));
 // 062 는 감시 시작 시각을 「지금」으로 심는다 — 가짜 주문보다 앞으로 당긴다.
 await h.pg.query("UPDATE app_settings SET value=(now()-interval '2 days')::text WHERE key='reviewer_log_capture_cutoff'");
 return h;
}
async function insert(h,n,cols={}){
 const row={id:U(n),owner_reviewer_id:OWNER,sheet_id:'local-sheet',tab_name:'탭'+n,recipient:'명의'+n,phone:'01012345678',mirror_status:'written',...cols};
 const keys=Object.keys(row);
 await h.pg.query(`INSERT INTO order_submissions(${keys})VALUES(${keys.map((_,i)=>'$'+(i+1))})`,
  keys.map(k=>k==='capture_flags'&&row[k]!=null?JSON.stringify(row[k]):row[k]));
 return row.id;
}
const flagsOf=async(h,id)=>(await h.pg.query('SELECT capture_flags FROM order_submissions WHERE id=$1',[id])).rows[0].capture_flags;

describe('migration 266 — 대상만 표시한다',()=>{
 let h,firstRun;
 const OLD={flags:[{code:'price_diff',expected:1,paid:2}],booking:{result:'match'}};
 const rush=(n,extra={})=>insert(h,n,{tab_name:RUSH,source:'order_submit',submitted_at:'2027-01-01T22:30:00Z',...extra});
 const snapshot=async()=>(await h.pg.query('SELECT id,xmin::text AS x,to_jsonb(os) AS row FROM order_submissions os ORDER BY id')).rows;
 const marked=async n=>isCaptureWaived(await flagsOf(h,U(n)));
 let before266;
 before(async()=>{
  h=await world();
  await rush(1);
  await rush(2,{capture_flags:OLD});
  await rush(3,{submitted_at:'2027-01-01T22:00:00Z'});                 // 창의 첫 순간
  await rush(4,{submitted_at:'2027-01-01T21:59:59Z'});                 // 1초 이르다
  await rush(5,{submitted_at:'2027-01-01T23:29:59Z'});                 // 창의 마지막 초
  await rush(6,{submitted_at:'2027-01-01T23:30:00Z'});                 // 1초 늦다
  await rush(7,{tab_name:'campaign:camp_52f8fec00655',submitted_at:'2027-01-02T00:33:00Z'}); // 09:33 의 그 주문
  await rush(8,{tab_name:'campaign:camp_52f8fec00655'});               // 다른 공고, 같은 시각
  await rush(9,{capture_file_id:'f'});
  await rush(10,{capture_uploaded_at:'2027-01-01T22:31:00Z'});
  await rush(11,{deleted_at:'2027-01-02T01:00:00Z'});
  await rush(12,{source:'manual'});
  await h.pg.query("UPDATE order_submissions SET tab_name=$2,source='order_submit',submitted_at='2027-01-01T22:30:00Z' WHERE id=$1",[BUNDLE,RUSH]); // 동시진행 묶음
  before266=await snapshot();
  await h.pg.exec(migration('266_capture_waived_rush_outage.sql'));
  firstRun=await snapshot();
 });
 after(()=>h.pg.close());

 test('빈 capture_flags 에도 표시가 붙고 모양이 맞다',async()=>{
  const {captureWaived}=await flagsOf(h,U(1))||{};
  assert.equal(captureWaived?.reason,'rush_outage');assert.equal(captureWaived.decision,575);
  assert.match(captureWaived.at,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
 });
 test('기존 flags·booking 키는 그대로 남는다',async()=>{
  const {captureWaived,...rest}=await flagsOf(h,U(2));
  assert.ok(captureWaived);assert.deepEqual(rest,OLD);
 });
 test('capture_flags 말고는 어느 칸도 바뀌지 않는다',()=>{
  const strip=rows=>rows.map(({id,row})=>{const {capture_flags,...rest}=row;return {id,...rest};});
  assert.deepEqual(strip(firstRun),strip(before266));
 });
 test('창의 첫 순간은 대상',async()=>assert.equal(await marked(3),true));
 test('창보다 1초 이른 주문은 대상 아님',async()=>assert.equal(await marked(4),false));
 test('창의 마지막 초는 대상',async()=>assert.equal(await marked(5),true));
 test('08:30 정각부터는 대상 아님',async()=>assert.equal(await marked(6),false));
 test('09:33 의 다른 공고 주문은 대상 아님',async()=>assert.equal(await marked(7),false));
 test('같은 시각의 다른 공고 주문은 대상 아님',async()=>assert.equal(await marked(8),false));
 test('캡처 파일이 이미 있는 주문은 대상 아님',async()=>assert.equal(await marked(9),false));
 test('캡처 올린 시각이 있는 주문은 대상 아님',async()=>assert.equal(await marked(10),false));
 test('삭제한 주문은 대상 아님',async()=>assert.equal(await marked(11),false));
 test('직접 제출이 아닌 주문은 대상 아님',async()=>assert.equal(await marked(12),false));
 test('동시진행 묶음 주문은 대상 아님',async()=>assert.equal(isCaptureWaived(await flagsOf(h,BUNDLE)),false));
 test('두 번 돌려도 아무 줄도 다시 쓰지 않는다',async()=>{
  await h.pg.exec(migration('266_capture_waived_rush_outage.sql'));
  assert.deepEqual(await snapshot(),firstRun);
 });
 test('결정 575 의 롤백 문장은 표시만 걷어 내고, 비면 NULL 로 되돌린다',async()=>{
  const dir=path.resolve(__dirname,'../../docs/decisions');
  const doc=fs.readdirSync(dir).find(f=>f.startsWith('575-'));
  const sql=fs.readFileSync(path.join(dir,doc),'utf8').match(/```sql\n([\s\S]*?)```/)[1];
  await h.pg.exec(sql);
  assert.deepEqual([await flagsOf(h,U(1)),await flagsOf(h,U(2))],[null,OLD]);
 });
});

test('SQL 판정과 JS 판정이 같은 답을 낸다',async()=>{
 const h=await world();
 try{
  const cases=[[null,false],[{},false],[{flags:[]},false],[{booking:{}},false],[{captureWaived:null},false],[{captureWaived:true},false],[{captureWaived:[]},false],[{captureWaived:MARK},true]];
  for(const [i,[flags,want]]of cases.entries()){
   await insert(h,i+1,{capture_flags:flags});
   const row=(await h.pg.query(`SELECT ${captureWaivedSql('os')} AS w FROM order_submissions os WHERE id=$1`,[U(i+1)])).rows[0];
   assert.deepEqual([row.w,isCaptureWaived(flags)],[want,want],JSON.stringify(flags));
  }
 }finally{await h.pg.close();}
});

describe('리뷰어 홈 목록 두 개',()=>{
 let h,handler;
 const ago=minutes=>new Date(Date.now()-minutes*60000).toISOString();
 async function order(n,{mark=false,...cols}={}){
  const id=await insert(h,n,{submitted_at:ago(30+n),capture_flags:mark?{captureWaived:MARK}:null,...cols});
  await h.pg.query("INSERT INTO tab_configs(sheet_id,tab_name,tab_gid,display_name) VALUES('local-sheet',$1,'',$1)",['탭'+n]);
  return id;
 }
 const itemOf=async id=>(await h.core.getForReviewer({session:self,orderSubmissionId:id})).item;
 const addPhoto=async id=>{
  const item=await itemOf(id);
  return h.core.addSupplement({session:self,orderSubmissionId:id,channel:'single',imageBase64:IMAGE.toString('base64'),mimeType:'image/png',requestKey:randomUUID(),expectedEvidenceHash:item.channels[0].evidenceHash,requestCheck:false});
 };
 const homeIds=async()=>(await h.core.listForReviewer({session:self,limit:100})).items.map(i=>i.orderSubmissionId);
 let PLAIN,WAIVED,SUPPLEMENTED,ASKED;
 before(async()=>{
  h=await world();
  await h.pg.query('UPDATE order_submissions SET deleted_at=now()');   // 준비물의 기본 주문 둘은 뺀다
  PLAIN=await order(1);
  WAIVED=await order(2,{mark:true});
  SUPPLEMENTED=await order(3,{mark:true});
  await addPhoto(SUPPLEMENTED);
  ASKED=await order(4,{mark:true});
  const hash=(await itemOf(ASKED)).channels[0].evidenceHash;
  await h.pg.query("INSERT INTO purchase_capture_check_requests(order_submission_id,channel,evidence_hash,status,note) VALUES($1,'single',$2,'needs_photo','사진을 올려 주세요')",[ASKED,hash]);
  const poolPath=require.resolve('../src/db/pool');
  require.cache[poolPath]={id:poolPath,filename:poolPath,loaded:true,exports:h.db};
  const stack=require('../src/routes/reviewer.routes').stack.find(l=>l.route&&l.route.path==='/my-missing-captures').route.stack;
  handler=stack[stack.length-1].handle;
 });
 after(()=>h.pg.close());

 const missing=()=>new Promise((resolve,reject)=>{
  const res={status(){return this;},json:body=>resolve(body.items.map(i=>i.id))};
  Promise.resolve(handler({query:{phone8:'12345678'}},res,reject)).catch(reject);
 });
 test('옛 보완 목록: 표시 없는 주문은 그대로 나온다',async()=>assert.ok((await missing()).includes(PLAIN)));
 test('옛 보완 목록: 표시한 주문은 사진·요청과 상관없이 없다',async()=>{
  const ids=await missing();
  for(const id of [WAIVED,SUPPLEMENTED,ASKED])assert.ok(!ids.includes(id),id);
 });
 test('홈 목록: 표시 없는 주문은 그대로 나온다',async()=>assert.ok((await homeIds()).includes(PLAIN)));
 test('홈 목록: 표시했고 사진이 없는 주문은 없다',async()=>assert.ok(!(await homeIds()).includes(WAIVED)));
 test('홈 목록: 표시했어도 스스로 올린 사진이 있으면 나온다',async()=>assert.ok((await homeIds()).includes(SUPPLEMENTED)));
 test('홈 목록: 담당자가 보완을 요청한 주문은 나온다',async()=>assert.ok((await homeIds()).includes(ASKED)));
 test('주문을 직접 열면 종전대로 사진을 더할 수 있다',async()=>{
  const item=await itemOf(WAIVED);
  assert.deepEqual([item.channels[0].photos.length,item.channels[0].capabilities.canAdd],[0,true]);
 });
 test('남은 것이 표시한 주문뿐이면 오류가 아니라 빈 목록',async()=>{
  await h.pg.query('UPDATE order_submissions SET deleted_at=now() WHERE id<>$1',[WAIVED]);
  const list=await h.core.listForReviewer({session:self});
  assert.deepEqual([list.items,list.hasMore],[[],false]);
 });
});

describe('직원 리뷰어 기록 경고',()=>{
 let h,wv,ev;
 const PLAIN=U(1),WAIVED=U(2);
 const events=async()=>Object.fromEntries((await h.pg.query("SELECT order_submission_id::text AS id,resolved_by FROM reviewer_event_logs WHERE event_type='order_no_capture'")).rows.map(r=>[r.id,r.resolved_by]));
 const clear=()=>h.pg.query('DELETE FROM reviewer_event_logs');
 before(async()=>{
  h=await world();
  await h.pg.query('UPDATE order_submissions SET deleted_at=now()');
  const submitted_at=new Date(Date.now()-60*60000).toISOString();
  await insert(h,1,{submitted_at});
  await insert(h,2,{submitted_at,capture_flags:{captureWaived:MARK}});
  wv=require('../src/services/writtenVerify.service');ev=require('../src/services/reviewerEventLog.service');
  wv.__setPoolForTest(h.db);ev.__setPoolForTest(h.db);
 });
 after(()=>h.pg.close());

 test('감지: 표시 없는 주문은 종전대로 경고한다',async()=>{
  await clear();await wv.detectMissingCaptures({limit:50});
  assert.ok(PLAIN in await events());
 });
 test('감지: 표시한 주문은 경고를 만들지 않는다',async()=>{
  await clear();await wv.detectMissingCaptures({limit:50});
  assert.ok(!(WAIVED in await events()));
 });
 test('자동 해결: 표시한 주문의 열린 경고는 닫고, 표시 없는 것은 남긴다',async()=>{
  await clear();
  for(const id of [PLAIN,WAIVED])await h.pg.query("INSERT INTO reviewer_event_logs(event_type,severity,message,order_submission_id) VALUES('order_no_capture','warn','x',$1)",[id]);
  await ev.autoResolveHealed();
  assert.deepEqual(await events(),{[PLAIN]:null,[WAIVED]:'auto:capture'});
 });
});
