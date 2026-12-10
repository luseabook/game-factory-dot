import {randomUUID,randomBytes,createHash,createPublicKey,timingSafeEqual,verify} from 'node:crypto';
const key=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(x);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const h=x=>createHash('sha256').update(x).digest('hex');
const parse=x=>x&&JSON.parse(x);
export const canonical=x=>JSON.stringify(Array.isArray(x)?x.map(v=>JSON.parse(canonical(v))):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,JSON.parse(canonical(x[k]))])):x);
export const LEASE_MS=60_000, MAX_JOB_MS=10*60_000, MAX_ATTEMPTS=3;
const work=new Set(['H5_BUILD','CHROMIUM_CAPTURE','BUYER_PREVIEW']);
const hosts=new Set(['FIRECRACKER','KATA']);
function checkedSignature(domain,value,signature,publicKey){
  if(typeof signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature))return false;
  try{
    const pub=publicKey?.type==='public'?publicKey:createPublicKey(publicKey),sig=Buffer.from(signature,'base64url');
    return pub.asymmetricKeyType==='ed25519'&&sig.length===64&&sig.toString('base64url')===signature&&verify(null,Buffer.from(domain+'\n'+canonical(value)),pub,sig);
  }catch{return false;}
}
export function poolBinding(p){
  return {id:p.id,runtime:p.runtime,dedicated:p.dedicated,attestationSha256:p.attestationSha256,imageDigest:p.imageDigest,
    validUntil:p.validUntil,tenants:p.tenants,kinds:p.kinds,capacity:p.capacity,workers:p.workers,publicKey:p.publicKey};
}
const eq=(a,b)=>hex(a)&&hex(b)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const publicJob=x=>({id:x.id,tenantId:x.tenant,projectId:x.project,versionId:x.version,buildSha256:x.build,kind:x.kind,inputSha256:x.input_hash,state:x.state,attempt:x.attempt,generation:x.generation,poolId:x.pool,leaseUntil:x.lease_until||null,result:x.result?JSON.parse(x.result):null});
export function install(db){
  db.exec(`
  CREATE TABLE IF NOT EXISTS iso_jobs(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,project TEXT NOT NULL,version TEXT NOT NULL,epoch INTEGER NOT NULL,build TEXT NOT NULL,kind TEXT NOT NULL,input TEXT NOT NULL,input_hash TEXT NOT NULL,ref TEXT NOT NULL,pool TEXT NOT NULL,
    state TEXT NOT NULL,attempt INTEGER NOT NULL,generation INTEGER NOT NULL,worker TEXT,token_hash TEXT,leased_at INTEGER,lease_until INTEGER,result TEXT,event_time INTEGER NOT NULL,UNIQUE(tenant,ref)) STRICT;
  CREATE TABLE IF NOT EXISTS iso_events(n INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL REFERENCES iso_jobs(id),tenant TEXT NOT NULL,at INTEGER NOT NULL,event TEXT NOT NULL,actor TEXT NOT NULL,metadata TEXT NOT NULL) STRICT;
  CREATE TRIGGER IF NOT EXISTS iso_event_no_delete BEFORE DELETE ON iso_events BEGIN SELECT RAISE(ABORT,'immutable isolation history'); END;
  CREATE TRIGGER IF NOT EXISTS iso_event_no_update BEFORE UPDATE ON iso_events BEGIN SELECT RAISE(ABORT,'immutable isolation history'); END;
  `);
}
function pool(ctx,id,kind,{mustWorker=false}={}){
  const p=Array.isArray(ctx.pools)?ctx.pools.find(x=>x.id===id):null;
  if(!p||!hosts.has(p.runtime)||p.dedicated!==true||!hex(p.attestationSha256)||!hex(p.imageDigest)||!Number.isSafeInteger(p.validUntil)||p.validUntil<=ctx.now||
    !Array.isArray(p.tenants)||!p.tenants.includes(ctx.actor.tenantId)||!Array.isArray(p.kinds)||!p.kinds.includes(kind)||
    !Number.isInteger(p.capacity)||p.capacity<1||p.capacity>20||
    (mustWorker&&(!Array.isArray(p.workers)||!p.workers.includes(ctx.actor.userId)))) return null;
  if(ctx.isolationEnabled!==true||!checkedSignature('game-factory-pool-attestation-v1',poolBinding(p),p.attestationSignature,ctx.isolationAttestationKey))return null;
  let pub;try{pub=createPublicKey(p.publicKey);}catch{return null;}
  return pub.asymmetricKeyType==='ed25519'?{...p,pub}:null;
}
function sameProject(ctx,j){
  const p=ctx.resolveProject?.(j.project);
  return !!p&&p.tenantId===j.tenant&&p.versionId===j.version&&p.ownerEpoch===j.epoch&&p.buildSha256===j.build;
}
function receipt(ctx,p,row,b){
  const a=b?.receipt, sig=b?.signature;
  if(!a||Array.isArray(a)||typeof a!=='object'||typeof sig!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(sig))return null;
  const fields=['jobId','generation','inputSha256','artifactSha256','attestationSha256','imageDigest','vmId','result','stdoutSha256','finishedAt'];
  if(Object.keys(a).length!==fields.length||fields.some(k=>!Object.hasOwn(a,k)))return null;
  if(a.jobId!==row.id||a.generation!==row.generation||a.inputSha256!==row.input_hash||a.attestationSha256!==p.attestationSha256||
    a.imageDigest!==p.imageDigest||!key(a.vmId)||!hex(a.stdoutSha256)||!Number.isSafeInteger(a.finishedAt)||a.finishedAt<row.leased_at||a.finishedAt>ctx.now+5000||
    !['VERIFIED','RETRY_INFRA','REJECTED'].includes(a.result)||!hex(a.artifactSha256))return null;
  const bytes=Buffer.from(sig,'base64url');
  if(bytes.length!==64||bytes.toString('base64url')!==sig||!verify(null,Buffer.from('game-factory-isolation-v1\n'+canonical(a)),p.pub,bytes))return null;
  return a;
}
export function handle(ctx,action,b){
  const {db,actor,now,fail}=ctx;
  const deny=(ok,c,m,s=409)=>{if(!ok)fail(c,m,s);};
  if(!actor||!key(actor.tenantId)||!key(actor.userId)||!Number.isSafeInteger(now))fail('ISOLATION_IDENTITY','缺少有效执行身份',403);
  const self=(id)=>key(id)?db.prepare('SELECT * FROM iso_jobs WHERE id=? AND tenant=?').get(id,actor.tenantId):null;
  const event=(j,name,metadata={})=>db.prepare('INSERT INTO iso_events(job,tenant,at,event,actor,metadata) VALUES (?,?,?,?,?,?)').run(j.id,j.tenant,now,name,actor.userId,canonical(metadata));
  const role=(...roles)=>deny(roles.includes(actor.role),'FORBIDDEN','该角色无权操作隔离作业',403);
  switch(action){
    case 'isolation.list':{
      role('owner','operator','reviewer','auditor','worker');return {jobs:db.prepare('SELECT * FROM iso_jobs WHERE tenant=? ORDER BY event_time DESC LIMIT 100').all(actor.tenantId).map(publicJob)};
    }
    case 'isolation.enqueue':{
      role('owner','operator');
      const p=key(b.projectId)?ctx.resolveProject?.(b.projectId):null;
      deny(p&&p.tenantId===actor.tenantId&&p.versionId===b.versionId&&p.buildSha256===b.buildSha256&&hex(p.buildSha256)&&Number.isInteger(p.ownerEpoch),'NOT_FOUND','项目版本不存在或不属于当前租户',404);
      deny(work.has(b.kind)&&key(b.poolId)&&key(b.reference),'BAD_INPUT','需要受支持作业、目标池和幂等编号',422);
      deny(pool(ctx,b.poolId,b.kind),'ISOLATION_POOL_UNAVAILABLE','没有生效的专用隔离执行池',409);
      const check=ctx.resolveIsolatedInput?.({project:p,kind:b.kind,actor});
      deny(check?.approved===true&&hex(check.sourceSha256)&&key(check.artifactRef),'ISOLATION_INPUT_UNVERIFIED','只接收已注册、按租户验证的输入',403);
      // References only; the control plane never receives or executes third-party code.
      const input={artifactRef:check.artifactRef,sourceSha256:check.sourceSha256,tenantId:p.tenantId,projectId:p.id,versionId:p.versionId,ownerEpoch:p.ownerEpoch,buildSha256:p.buildSha256,kind:b.kind};
      const inputText=canonical(input),inputHash=h(inputText);
      const old=db.prepare('SELECT * FROM iso_jobs WHERE tenant=? AND ref=?').get(actor.tenantId,b.reference);
      if(old){deny(old.input_hash===inputHash&&old.pool===b.poolId,'ISOLATION_REFERENCE_CONFLICT','作业号已用于不同输入');return {job:publicJob(old)};}
      const id=randomUUID();
      db.prepare("INSERT INTO iso_jobs(id,tenant,project,version,epoch,build,kind,input,input_hash,ref,pool,state,attempt,generation,event_time) VALUES(?,?,?,?,?,?,?,?,?,?,?,'QUEUED',0,0,?)").run(id,p.tenantId,p.id,p.versionId,p.ownerEpoch,p.buildSha256,b.kind,inputText,inputHash,b.reference,b.poolId,now);
      const row=self(id);event(row,'ENQUEUED');return {job:publicJob(row)};
    }
    case 'isolation.claim':{
      role('worker');
      const p=pool(ctx,b.poolId,b.kind,{mustWorker:true});deny(p,'ISOLATION_POOL_UNAVAILABLE','节点未获池授权',403);
      const expired=db.prepare("SELECT * FROM iso_jobs WHERE tenant=? AND pool=? AND state='LEASED' AND lease_until<=?").all(actor.tenantId,p.id,now);
      for(const x of expired){const state=x.attempt>=MAX_ATTEMPTS?'INFRA_EXHAUSTED':'QUEUED';db.prepare("UPDATE iso_jobs SET state=?,worker=NULL,token_hash=NULL,leased_at=NULL,lease_until=NULL,event_time=? WHERE id=?").run(state,now,x.id);event(x,'LEASE_EXPIRED',{state});}
      const active=db.prepare("SELECT count(*) n FROM iso_jobs WHERE pool=? AND state='LEASED' AND lease_until>?").get(p.id,now).n;
      const busy=db.prepare("SELECT 1 FROM iso_jobs WHERE tenant=? AND worker=? AND state='LEASED' AND lease_until>?").get(actor.tenantId,actor.userId,now);
      if(active>=p.capacity||busy)return {job:null};
      const rows=db.prepare("SELECT * FROM iso_jobs WHERE tenant=? AND pool=? AND kind=? AND state='QUEUED' ORDER BY event_time,id LIMIT 100").all(actor.tenantId,p.id,b.kind);
      let row=null;
      for(const x of rows){if(sameProject(ctx,x)){row=x;break;}db.prepare("UPDATE iso_jobs SET state='STALE',event_time=? WHERE id=?").run(now,x.id);event(x,'OWNER_OR_BUILD_CHANGED');}
      if(!row)return {job:null};
      const token=randomBytes(32).toString('base64url');
      db.prepare("UPDATE iso_jobs SET state='LEASED',worker=?,attempt=attempt+1,generation=generation+1,token_hash=?,leased_at=?,lease_until=?,event_time=? WHERE id=? AND state='QUEUED'").run(actor.userId,h(token),now,now+LEASE_MS,now,row.id);
      row=self(row.id);event(row,'LEASED',{generation:row.generation});return {job:publicJob(row),leaseToken:token,input:parse(row.input)};
    }
    case 'isolation.renew':
    case 'isolation.complete':{
      role('worker');const row=self(b.jobId);
      deny(row&&row.state==='LEASED'&&row.worker===actor.userId&&row.generation===b.generation&&typeof b.leaseToken==='string'&&b.leaseToken.length===43&&eq(row.token_hash,h(b.leaseToken))&&row.lease_until>now,'ISOLATION_LEASE_STALE','租约已失效或不属于当前节点',409);
      const p=pool(ctx,row.pool,row.kind,{mustWorker:true});deny(p&&sameProject(ctx,row),'ISOLATION_AUTHORITY_CHANGED','隔离配置或项目归属已失效',409);
      if(action==='isolation.renew'){
        const end=Math.min(now+LEASE_MS,row.leased_at+MAX_JOB_MS);deny(end>now,'ISOLATION_RUNTIME_LIMIT','超过该租约最大运行时间',409);
        db.prepare('UPDATE iso_jobs SET lease_until=?,event_time=? WHERE id=?').run(end,now,row.id);return {job:publicJob(self(row.id))};
      }
      const proof=receipt(ctx,p,row,b);deny(proof,'ISOLATION_RECEIPT_UNVERIFIED','隔离节点回执签名、环境身份或输入不匹配',403);
      const state=proof.result==='RETRY_INFRA'?(row.attempt<MAX_ATTEMPTS?'QUEUED':'INFRA_EXHAUSTED'):proof.result;
      db.prepare('UPDATE iso_jobs SET state=?,result=?,worker=NULL,token_hash=NULL,leased_at=NULL,lease_until=NULL,event_time=? WHERE id=?').run(state,canonical(proof),now,row.id);
      event(row,'RECEIPT_VERIFIED',{state,artifactSha256:proof.artifactSha256,generation:row.generation});
      return {job:publicJob(self(row.id))};
    }
    default:fail('NOT_FOUND','未知隔离执行操作',404);
  }
}

export function approvedPool(ctx,poolId,kind) { return pool(ctx,poolId,kind); }

/** Validate external media result bytes and scope without ever trusting an unverified render. */
export function verifyFrameReceipt(request,response,publicKey){
  const manifest=response?.manifest;
  if(!manifest||manifest.requestSha256!==request?.requestSha256||manifest.sessionId!==request.sessionId||
    manifest.poolId!==request.poolId||manifest.attestationSha256!==request.attestationSha256||
    !['VERIFIED','TECHNICAL_FAILURE'].includes(manifest.status)||
    !checkedSignature('game-factory-isolated-frame-v1',manifest,response.signature,publicKey))return null;
  if(manifest.status==='TECHNICAL_FAILURE')return {status:'TECHNICAL_FAILURE',requestSha256:manifest.requestSha256};
  if(!hex(manifest.sha256)||typeof response.base64!=='string'||response.base64.length>2800000)return null;
  const bytes=Buffer.from(response.base64,'base64');
  if(!bytes.length||bytes.toString('base64')!==response.base64||!eq(h(bytes),manifest.sha256))return null;
  return {status:'VERIFIED',requestSha256:manifest.requestSha256,sha256:manifest.sha256,bytes};
}

export async function requestVerifiedFrame({request,pool,endpoint,token,fetcher=globalThis.fetch}){
  if(!request||!pool||!endpoint||!token)return null;
  let target;
  try{target=new URL(endpoint);}catch{return null;}
  if(target.protocol!=='https:'||target.username||target.password||target.search||target.hash)return null;
  try{
    const response=await fetcher(target,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,'Idempotency-Key':request.requestSha256},body:canonical(request),redirect:'error',signal:AbortSignal.timeout(3500)});
    if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('application/json'))return null;
    const chunks=[];let total=0;
    for await(const c of response.body){total+=c.length;if(total>2900000)return null;chunks.push(c);}
    return verifyFrameReceipt(request,JSON.parse(Buffer.concat(chunks).toString('utf8')),pool.pub);
  }catch{return null;}
}

export async function requestVerifiedCleanup({request,pool,endpoint,token,fetcher=globalThis.fetch}){
  if(!request||!pool||!token)return null;
  let target;
  try{target=new URL(endpoint);}catch{return null;}
  if(target.protocol!=='https:'||target.username||target.password||target.search||target.hash)return null;
  try{
    const reply=await fetcher(target,{method:'POST',redirect:'error',signal:AbortSignal.timeout(3500),headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,'Idempotency-Key':request.requestSha256},body:canonical(request)});
    if(!reply.ok||!reply.body||!reply.headers.get('content-type')?.startsWith('application/json'))return null;
    const chunks=[];let size=0;for await(const c of reply.body){size+=c.length;if(size>16000)return null;chunks.push(c);}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8')),m=data.manifest;
    if(!m||m.status!=='CLEANED'||!Object.keys(request).every(k=>m[k]===request[k])||
      !checkedSignature('game-factory-isolated-cleanup-v1',m,data.signature,pool.pub))return null;
    return m;
  }catch{return null;}
}
