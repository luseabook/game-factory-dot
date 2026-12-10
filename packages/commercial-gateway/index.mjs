import {randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {handle as billing,getProviderSecret,hash,keySafe} from '../commercial-platform/index.mjs';

const classifications=new Set(['PUBLIC','INTERNAL','RESTRICTED']);
const purposes=new Set(['CONCEPT','ART_ANCHOR','ART_VARIANT','PRODUCER_REVIEW']);
const limit=64*1024;
export function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS comm_gateway_jobs(
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, requester TEXT NOT NULL, reference TEXT NOT NULL,
    provider TEXT NOT NULL, purpose TEXT NOT NULL, classification TEXT NOT NULL, credential_id TEXT NOT NULL,
    amount INTEGER NOT NULL, hold TEXT NOT NULL, route_sha TEXT NOT NULL, payload TEXT NOT NULL, request_sha TEXT NOT NULL,
    state TEXT NOT NULL, approver TEXT, approved_at INTEGER, updated_at INTEGER NOT NULL, result_sha TEXT, result TEXT,
    UNIQUE(tenant,reference)
  ) STRICT;`);
}
function routeFor(routes,provider,purpose,classification){
  const r=Array.isArray(routes)?routes.find(x=>x.provider===provider&&x.purposes?.includes(purpose)&&x.classifications?.includes(classification)):null;
  if(!r||typeof r[ 'endpoint' ]!=='string'||!Number.isSafeInteger(r.maxCredits)||r.maxCredits<1)return null;
  let url;try{url=new URL(r.endpoint);}catch{return null;}
  if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search||isIP(url.hostname.replace(/^\[|\]$/g,''))||!url.hostname.includes('.')||/\.(?:internal|local|localhost|test)$/i.test(url.hostname))return null;
  const rest={endpoint:url.href,provider:r.provider,purposes:r.purposes,classifications:r.classifications,maxCredits:r.maxCredits};
  return {...rest,digest:hash(JSON.stringify(rest))};
}
const summary = j=>({id:j.id,reference:j.reference,provider:j.provider,purpose:j.purpose,classification:j.classification,
  amount:j.amount,state:j.state,requestedBy:j.requester,approver:j.approver,updatedAt:j.updated_at,resultSha256:j.result_sha});
function get(db,t,id){return db.prepare('SELECT * FROM comm_gateway_jobs WHERE tenant=? AND id=?').get(t,id);}
export function handle(ctx,action,b) {
  const {db,actor:{tenantId:t,userId:u,role},now,fail}=ctx;
  if(!['owner','operator','auditor'].includes(role))fail('FORBIDDEN','当前角色不能访问生成作业',403);
  if(action==='gateway.list')return {jobs:db.prepare('SELECT * FROM comm_gateway_jobs WHERE tenant=? ORDER BY updated_at DESC LIMIT 100').all(t).map(summary)};
  if(action==='gateway.result'){
    const j=keySafe(b.jobId)?get(db,t,b.jobId):null;
    if(!j||j.state!=='SUCCEEDED')fail('NOT_FOUND','没有可用的已核验结果',404);
    if(role==='auditor')return {job:summary(j)};
    return {job:summary(j),output:JSON.parse(j.result)};
  }
  if(action==='gateway.create'){
    if(role==='auditor')fail('FORBIDDEN','审计角色不能创建生成作业',403);
    if(!keySafe(b.reference)||!keySafe(b.credentialId)||!purposes.has(b.purpose)||!classifications.has(b.classification)||b.classification==='RESTRICTED'||
      typeof b.prompt!=='string'||!b.prompt.trim()||Buffer.byteLength(b.prompt)>limit||!Number.isSafeInteger(b.amount)||b.amount<1)fail('BAD_INPUT','请求超限、分类不允许或参数不完整',422);
    const route=routeFor(ctx.routes,b.provider,b.purpose,b.classification);
    if(!route||b.amount>route.maxCredits||!ctx.vaultKey)fail('ROUTE_DISABLED','没有满足数据和预算条件的已批准供应商',409);
    getProviderSecret(ctx,{credentialId:b.credentialId,provider:b.provider}); // confirms scoped encrypted credential, no egress
    if(db.prepare('SELECT 1 FROM comm_gateway_jobs WHERE tenant=? AND reference=?').get(t,b.reference))fail('DUPLICATE_REFERENCE','同一业务号已经存在',409);
    const held=billing({...ctx,gatewayInternal:true},'billing.reserve',{reference:'gen:'+hash(b.reference).slice(0,32),amount:b.amount});
    const id=randomUUID(), payload=JSON.stringify({jobId:id,purpose:b.purpose,input:b.prompt});
    db.prepare(`INSERT INTO comm_gateway_jobs(id,tenant,requester,reference,provider,purpose,classification,credential_id,amount,hold,route_sha,payload,request_sha,state,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'AWAITING_APPROVAL',?)`).run(id,t,u,b.reference,b.provider,b.purpose,b.classification,b.credentialId,b.amount,held.reservationId,route.digest,payload,hash(payload),now);
    return {job:summary(get(db,t,id)),creditState:held.state};
  }
  const j=keySafe(b.jobId)?get(db,t,b.jobId):null;
  if(!j)fail('NOT_FOUND','生成作业不存在',404);
  if(role!=='owner')fail('FORBIDDEN','只有工作室所有者可批准发送或取消',403);
  if(action==='gateway.approve'){
    if(j.state!=='AWAITING_APPROVAL')fail('INVALID_STATE','该作业不能批准',409);
    if(u===j.requester)fail('INDEPENDENT_APPROVAL_REQUIRED','下单和外发批准需不同身份',403);
    if(b.confirm!==true||b.classification!==j.classification)fail('APPROVAL_REQUIRED','须确认准确的数据分类及外发',422);
    const route=routeFor(ctx.routes,j.provider,j.purpose,j.classification);
    if(!route||route.digest!==j.route_sha)fail('ROUTE_CHANGED','供应商范围已改变，须重新评估',409);
    db.prepare("UPDATE comm_gateway_jobs SET state='APPROVED',approver=?,approved_at=?,updated_at=? WHERE id=?").run(u,now,now,j.id);
    return {job:summary(get(db,t,j.id))};
  }
  if(action==='gateway.cancel'){
    if(!['AWAITING_APPROVAL','APPROVED'].includes(j.state))fail('RECONCILE_REQUIRED','已发或状态未知，不能直接退回预留',409);
    billing({...ctx,gatewayAuthorizedHold:j.hold},'billing.release',{reservationId:j.hold});
    db.prepare("UPDATE comm_gateway_jobs SET state='CANCELLED',updated_at=? WHERE id=?").run(now,j.id);
    return {job:summary(get(db,t,j.id))};
  }
  if(action==='gateway.reconcile'){
    if(!['DISPATCHED','RECONCILE'].includes(j.state))fail('INVALID_STATE','仅已发出或状态未知的作业需要对账',409);
    const proof=ctx.gatewayReconciliation?.[b.evidenceRef];
    if(!keySafe(b.evidenceRef)||proof?.jobId!==j.id||proof.tenantId!==t||proof.requestSha256!==j.request_sha||proof.provider!==j.provider||proof.confirmedNotAccepted!==true)
      fail('RECONCILIATION_UNVERIFIED','没有证明上游未受理的权威回执',403);
    billing({...ctx,gatewayAuthorizedHold:j.hold},'billing.release',{reservationId:j.hold});
    db.prepare("UPDATE comm_gateway_jobs SET state='NOT_ACCEPTED',updated_at=? WHERE id=?").run(now,j.id);
    return {job:summary(get(db,t,j.id))};
  }
  fail('NOT_FOUND','未知的生成器操作',404);
}

function transaction(db,fn){
  db.exec('BEGIN IMMEDIATE');
  try{const result=fn();db.exec('COMMIT');return result;}
  catch(e){db.exec('ROLLBACK');throw e;}
}
/** Dedicated runner entry, not called by console. Exchange must be configured and explicitly enabled. */
export async function processOne(ctx, fetcher=globalThis.fetch) {
  const {db,actor,fail}=ctx;
  if(ctx.dispatchEnabled!==true||actor.role!=='worker')fail('DISPATCH_DISABLED','未启用工作室授权的生成网关',403);
  const j=transaction(db,()=>{
    const p=db.prepare("SELECT * FROM comm_gateway_jobs WHERE tenant=? AND state='APPROVED' ORDER BY approved_at,id LIMIT 1").get(actor.tenantId);
    if(!p)return null;
    const route=routeFor(ctx.routes,p.provider,p.purpose,p.classification);
    if(!route||p.route_sha!==route.digest||hash(p.payload)!==p.request_sha)fail('ROUTE_CHANGED','配置或请求摘要改变，须人工处理',409);
    const secret=getProviderSecret(ctx,{credentialId:p.credential_id,provider:p.provider});
    db.prepare("UPDATE comm_gateway_jobs SET state='DISPATCHED',updated_at=? WHERE id=? AND state='APPROVED'").run(Date.now(),p.id);
    return {...p,route,secret};
  });
  if(!j)return {job:null};
  let result;
  try{
    const response=await fetcher(j.route.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',Authorization:'Bearer '+j.secret,'Idempotency-Key':j.id},body:j.payload});
    if(!response.ok||!String(response.headers.get('content-type')||'').startsWith('application/json')||!response.body)throw Error('provider receipt unavailable');
    const reader=response.body.getReader(),chunks=[];let n=0;
    for(;;) {const {value,done}=await reader.read();if(done)break;n+=value.length;if(n>2*1024*1024){await reader.cancel();throw Error('provider receipt too large');}chunks.push(value);}
    result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!result||result.jobId!==j.id||result.status!=='SUCCEEDED'||!keySafe(result.receiptId)||result.output===undefined)throw Error('not an authoritative success receipt');
  }catch{
    transaction(db,()=>db.prepare("UPDATE comm_gateway_jobs SET state='RECONCILE',updated_at=? WHERE id=? AND state='DISPATCHED'").run(Date.now(),j.id));
    return {job:summary(get(db,actor.tenantId,j.id))};
  }
  const content=JSON.stringify(result.output);
  transaction(db,()=>{
    const current=get(db,actor.tenantId,j.id);
    if(current.state!=='DISPATCHED')fail('STALE_DISPATCH','作业状态已改变，需要对账',409);
    // Internal accounting authority: only the verified successful dispatch settles the hold.
    billing({...ctx,actor:{...actor,role:'operator'},now:Date.now(),gatewayAuthorizedHold:j.hold},'billing.settle',{reservationId:j.hold});
    db.prepare("UPDATE comm_gateway_jobs SET state='SUCCEEDED',result_sha=?,result=?,updated_at=? WHERE id=?").run(hash(content),content,Date.now(),j.id);
  });
  return {job:summary(get(db,actor.tenantId,j.id))};
}
