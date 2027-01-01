'use strict';
// 구매사진 판정(purchaseCaptureSelfService 의 inspectInTx·viewInTx)이 행을 읽는 통로(결정 567).
// ★ 판정 규칙은 여기 두지 않는다. 같은 이름의 읽기 두 벌만 있다:
//   lockedReader = 한 주문 보기·사진 추가·직원 확인 — 종전 SQL·종전 잠금·종전 순서.
//   listReader   = 리뷰어 홈 목록 — 주문 전부의 행을 정해진 개수의 조회로 먼저 읽고(잠금 없음) 거기서 답한다.

const finishedColumns=()=>`tc.*,${require('./reviewObligation.service').finishedTabSql('tc.sheet_id','tc.tab_name','tc.tab_gid')} AS finished,EXISTS(SELECT 1 FROM index_master_archive a WHERE a.sheet_id=tc.sheet_id AND a.tab_name=tc.tab_name) AS archived`;

// 사진은 꾸밈이다(결정 370) — 이 조회가 실패해도 트랜잭션을 깨지 않게 SAVEPOINT 로 가둔다(실패 = null).
async function decoration(client,sql,params){
 try{await client.query('SAVEPOINT purchase_capture_thumb');}catch(_){return null;}
 try{
  const {rows}=await client.query(sql,params);
  await client.query('RELEASE SAVEPOINT purchase_capture_thumb');
  return rows;
 }catch(_){await client.query('ROLLBACK TO SAVEPOINT purchase_capture_thumb');await client.query('RELEASE SAVEPOINT purchase_capture_thumb');return null;}
}

// 참여 연결이 없는 작업 주문의 사진 = 그 작업에 연결된 공고에서(썸네일 있는 공고 우선). sheet·tab = 주문의 값.
const workThumbnailSql=(sheet,tab)=>`SELECT thumbnail_url FROM recruit_campaigns
     WHERE (linked_sheet_id=${sheet} AND linked_tab_name=${tab}) OR ${sheet}='campaign:'||recruit_campaigns.id
     ORDER BY (NULLIF(thumbnail_url,'') IS NULL),recruit_campaigns.id DESC LIMIT 1`;

function lockedReader(client){
 const all=async(sql,params)=>(await client.query(sql,params)).rows;
 const one=async(sql,params)=>(await all(sql,params))[0];
 return {
  order:id=>one('SELECT * FROM order_submissions WHERE id=$1 FOR UPDATE',[id]),
  owner:id=>one('SELECT id,phone8,sub_accounts FROM reviewers WHERE id=$1',[id]),
  participantIdentity:(ownerReviewerId,participantPhone8)=>require('./reviewerIdentity.service').resolveParticipantIdentity({client,ownerReviewerId,participantPhone8}),
  identityOwner:id=>one('SELECT owner_reviewer_id FROM reviewer_identities WHERE id=$1',[id]),
  cardBinding:id=>require('./reviewerIdentityCards.service').readOrderCardBinding(client,id),
  applications:ids=>all('SELECT * FROM campaign_applications WHERE id=ANY($1::int[]) ORDER BY id',[ids]),
  campaign:id=>one('SELECT * FROM recruit_campaigns WHERE id=$1',[id]),
  purchaseChannels:id=>all('SELECT channel FROM order_purchase_channels WHERE order_submission_id=$1 ORDER BY channel FOR UPDATE',[id]),
  // pairs = [[주문 시트,탭],[공고에 연결된 시트,탭]]
  tabConfigs:([direct,linked])=>all(`SELECT ${finishedColumns()} FROM tab_configs tc WHERE (sheet_id=$1 AND tab_name=$2) OR (sheet_id=$3 AND tab_name=$4)`,[...direct,...linked]),
  supplements:id=>all('SELECT * FROM purchase_capture_supplements WHERE order_submission_id=$1 ORDER BY id',[id]),
  uploadSession:id=>one('SELECT status,failure_code FROM purchase_submission_sessions WHERE order_submission_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 1',[id]),
  artifacts:id=>all("SELECT * FROM purchase_capture_artifacts WHERE order_submission_id=$1 AND status='committed' AND superseded_at IS NULL ORDER BY channel,role,id FOR UPDATE",[id]),
  checkRequests:id=>all('SELECT * FROM purchase_capture_check_requests WHERE order_submission_id=$1 ORDER BY created_at DESC,id DESC',[id]),
  workThumbnail:async order=>(await decoration(client,workThumbnailSql('$1','$2'),[order.sheet_id,order.tab_name]))?.[0]?.thumbnail_url,
 };
}

// caller = 호출자 확인(authorize)이 이미 읽은 소유자·참여 명의. 주문마다 다시 읽지 않는다.
// 조회 개수는 주문 수와 무관하다 — 대상이 없는 조회도 건너뛰지 않는다.
async function listReader(client,orderIds,caller){
 const all=async(sql,params)=>(await client.query(sql,params)).rows;
 const present=values=>[...new Set(values.filter(v=>v!=null))];
 const byKey=(rows,key='id')=>new Map(rows.map(row=>[row[key],row]));
 const perOrder=async sql=>{
  const out=new Map();
  for(const row of await all(sql,[orderIds])){if(!out.has(row.order_submission_id))out.set(row.order_submission_id,[]);out.get(row.order_submission_id).push(row);}
  return id=>out.get(id)||[];
 };

 const orders=byKey(await all('SELECT * FROM order_submissions WHERE id=ANY($1::uuid[])',[orderIds]));
 const found=[...orders.values()];
 const identities=byKey(await all('SELECT id,owner_reviewer_id FROM reviewer_identities WHERE id=ANY($1::uuid[])',[present(found.map(o=>o.participant_identity_id))]));
 const applications=await all('SELECT * FROM campaign_applications WHERE id=ANY($1::int[]) ORDER BY id',[present(found.flatMap(o=>[o.campaign_application_id,o.purchase_bundle_application_id]))]);
 // 주문의 카드 + 참여의 카드(주문 카드와 다를 수 있다 — 결정 568). 같은 번호는 한 번만.
 const cards=byKey(await require('./reviewerIdentityCards.service').readOrderCardBindings(client,present([...found,...applications].map(row=>row.participant_card_id))));
 const campaigns=byKey(await all('SELECT * FROM recruit_campaigns WHERE id=ANY($1::text[])',[present(applications.map(a=>a.campaign_id))]));
 const unlinked=found.filter(o=>o.campaign_application_id==null&&o.purchase_bundle_application_id==null);
 const thumbnails=byKey(await decoration(client,`SELECT k.order_id,t.thumbnail_url FROM unnest($1::uuid[],$2::text[],$3::text[]) AS k(order_id,sheet_id,tab_name)
     CROSS JOIN LATERAL (${workThumbnailSql('k.sheet_id','k.tab_name')}) t`,
  [unlinked.map(o=>o.id),unlinked.map(o=>o.sheet_id),unlinked.map(o=>o.tab_name)])||[],'order_id');
 const channels=await perOrder('SELECT order_submission_id,channel FROM order_purchase_channels WHERE order_submission_id=ANY($1::uuid[]) ORDER BY order_submission_id,channel');
 const pairs=[...found.map(o=>[o.sheet_id,o.tab_name]),...[...campaigns.values()].map(c=>[c.linked_sheet_id||'',c.linked_tab_name||'']),['','']];
 const configs=await all(`SELECT ${finishedColumns()} FROM tab_configs tc WHERE (tc.sheet_id,tc.tab_name) IN (SELECT * FROM unnest($1::text[],$2::text[]))`,[pairs.map(p=>p[0]),pairs.map(p=>p[1])]);
 const supplements=await perOrder('SELECT * FROM purchase_capture_supplements WHERE order_submission_id=ANY($1::uuid[]) ORDER BY order_submission_id,id');
 const sessions=byKey(await all('SELECT DISTINCT ON (order_submission_id) order_submission_id,status,failure_code FROM purchase_submission_sessions WHERE order_submission_id=ANY($1::uuid[]) ORDER BY order_submission_id,updated_at DESC,id DESC',[orderIds]),'order_submission_id');
 const artifacts=await perOrder("SELECT * FROM purchase_capture_artifacts WHERE order_submission_id=ANY($1::uuid[]) AND status='committed' AND superseded_at IS NULL ORDER BY order_submission_id,channel,role,id");
 const requests=await perOrder('SELECT * FROM purchase_capture_check_requests WHERE order_submission_id=ANY($1::uuid[]) ORDER BY order_submission_id,created_at DESC,id DESC');

 return {
  // 잠금 경로가 판정 앞에서 하는 연결 확인. 사라진 주문은 inspectInTx 가 "없음"으로 알린다.
  assertOrderLinks:id=>{const order=orders.get(id);if(order)require('./dualChannelLifecycle.service').assertOrderLinks(order,applications,campaigns);},
  order:id=>orders.get(id),
  owner:caller.owner,
  participantIdentity:caller.participantIdentity,
  identityOwner:id=>identities.get(id),
  cardBinding:id=>cards.get(id),
  // 주문의 campaign_application_id 는 bigint(글자 "18"), campaign_applications.id 는 integer(숫자 18) — 글자로 맞춘다.
  applications:ids=>{const wanted=ids.map(String);return applications.filter(a=>wanted.includes(String(a.id)));},
  campaign:id=>campaigns.get(id),
  purchaseChannels:channels,
  tabConfigs:wanted=>configs.filter(c=>wanted.some(([sheet,tab])=>c.sheet_id===sheet&&c.tab_name===tab)),
  supplements,
  uploadSession:id=>sessions.get(id),
  artifacts,
  checkRequests:requests,
  workThumbnail:order=>thumbnails.get(order.id)?.thumbnail_url,
 };
}
module.exports={lockedReader,listReader};
