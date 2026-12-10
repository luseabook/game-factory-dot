import {randomUUID} from 'node:crypto';

export const SCOPES=Object.freeze({
  INTERNAL_H5:Object.freeze([]),
  DOUYIN:Object.freeze(['ARTWORK_RIGHTS','DEVICE_DOUYIN']),
  EXTERNAL_TENANT:Object.freeze(['ARTWORK_RIGHTS','EXTERNAL_EXECUTION']),
  MARKETPLACE:Object.freeze(['ARTWORK_RIGHTS','PROVIDER_SETTLEMENT']),
});
const kinds=new Set(Object.values(SCOPES).flat());
const stage=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/u;
const SHA=/^[a-f0-9]{64}$/u;
const key=(x)=>typeof x==='string'&&stage.test(x);
const sha=(x)=>typeof x==='string'&&SHA.test(x);
const reference=(x)=>typeof x==='string'&&x===x.trim()&&x.length>0&&x.length<=320&&!/[\u0000-\u001f\u007f]/u.test(x);
const reason=(x)=>typeof x==='string'&&x.trim().length>0&&x.trim().length<=800;
const int=(x)=>Number.isSafeInteger(x)&&x>=0;
const parse=(r)=>r?JSON.parse(r.body):null;
const hasScope=(x)=>typeof x==='string'&&Object.hasOwn(SCOPES,x);
const exact=['tenantId','ownerEpoch','projectId','versionId','buildSha256','rulesetId','qualityId','approvalId'];
const readRoles=new Set(['owner','operator','reviewer','auditor']);
const evidenceRoles=new Set(['owner','operator','reviewer']);
const proposerRoles=new Set(['owner','operator']);

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_release_evidence (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL, build_sha TEXT NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL,
      digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('VERIFIED','REVOKED')), body TEXT NOT NULL,
      UNIQUE(tenant_id,project_id,owner_epoch,version_id,build_sha,kind,destination,digest)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_release_requests (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      version_id TEXT NOT NULL, build_sha TEXT NOT NULL, scope TEXT NOT NULL, destination TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('PENDING','APPROVED','REVOKED')), revision INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS gf_release_current
      ON gf_release_requests(tenant_id,project_id,owner_epoch,version_id,build_sha,scope,destination)
      WHERE state IN ('PENDING','APPROVED');
    CREATE TABLE IF NOT EXISTS gf_release_signatures (
      release_id TEXT NOT NULL REFERENCES gf_release_requests(id), role TEXT NOT NULL CHECK(role IN ('owner','reviewer')),
      user_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(release_id,role), UNIQUE(release_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_release_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, version_id TEXT NOT NULL,
      build_sha TEXT NOT NULL, type TEXT NOT NULL, actor_id TEXT NOT NULL, at_ms INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
  `);
}

function actorScope(ctx,record){
  const a=ctx.actor;
  if(!a||!readRoles.has(a.role))return false;
  if(record.tenantId===a.tenantId)return true;
  return a.role==='auditor'&&typeof ctx.release?.canAudit==='function'&&ctx.release.canAudit(a,record,ctx.db)===true;
}
function authority(ctx,projectId){
  if(!key(projectId)||typeof ctx.resolveProject!=='function')return null;
  const p=ctx.resolveProject(projectId);
  if(!p||p.id!==projectId||!key(p.tenantId)||!int(p.ownerEpoch)||p.ownerEpoch<1)return null;
  return p;
}
function bind(p) {
  return {projectId:p.id,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,versionId:p.versionId,
    buildSha256:p.buildSha256,rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId};
}
function hasBuild(p) {
  return !!p&&key(p.versionId)&&sha(p.buildSha256)&&key(p.rulesetId)&&key(p.qualityId)&&key(p.approvalId)&&p.qualityStatus==='PASS';
}
function same(a,b){return exact.every(k=>a[k]===b[k]);}
function policyOK(p,s) {
  if(!hasBuild(p)||!Number.isSafeInteger(p.qualityTotal)||p.qualityTotal>100) return false;
  if(s==='MARKETPLACE')return p.state==='APPROVED_LISTING'&&p.decision==='LISTING'&&p.qualityTotal>=85;
  return p.qualityTotal>=82&&((p.state==='APPROVED_SELF'&&p.decision==='SELF_USE')||
    (p.state==='APPROVED_LISTING'&&p.decision==='LISTING'));
}
function scopePermission(ctx,obj){
  if(ctx.release?.enabled!==true)return false;
  if(obj.scope==='INTERNAL_H5'&&typeof ctx.release.allowScope!=='function')return true;
  try{
    return typeof ctx.release.allowScope==='function'&&ctx.release.allowScope(
      Object.fromEntries([...exact,'scope','destination'].map(k=>[k,obj[k]])),ctx.db
    )===true;
  }catch{return false;}
}
function evidenceInput(e){
  return Object.fromEntries([...exact,'kind','destination','reference','digest'].map(k=>[k,e[k]]));
}
function verify(ctx,value){
  if(typeof ctx.release?.verifyEvidence!=='function'||!int(ctx.now))return null;
  const r=ctx.release.verifyEvidence(evidenceInput(value),ctx.actor,ctx.db);
  if(!r||r.verified!==true||
    ![...exact,'kind','destination','reference','digest'].every(k=>r[k]===value[k])||
    !key(r.issuerId)||!int(r.observedAt)||!int(r.validUntil)||r.observedAt>ctx.now||
    r.validUntil<=ctx.now||r.validUntil<=r.observedAt||
    (r.authorityRef!==undefined&&!reference(r.authorityRef)))return null;
  return r;
}
function getEvidence(db,id){return parse(db.prepare('SELECT body FROM gf_release_evidence WHERE id=?').get(id));}
function getRequest(db,id){return parse(db.prepare('SELECT body FROM gf_release_requests WHERE id=?').get(id));}
function approvals(db,id){
  return db.prepare('SELECT body FROM gf_release_signatures WHERE release_id=? ORDER BY rowid').all(id).map(parse);
}
function event(ctx,record,type,data={}){
  ctx.db.prepare(`INSERT INTO gf_release_events(tenant_id,project_id,version_id,build_sha,type,actor_id,at_ms,body)
    VALUES(?,?,?,?,?,?,?,?)`).run(record.tenantId,record.projectId,record.versionId,record.buildSha256,type,
      ctx.actor.userId,ctx.now,JSON.stringify(data));
}
function evidenceOK(ctx,e,request){
  if(!e||e.state!=='VERIFIED'||!same(e,request)||e.destination!==request.destination||
    !int(e.validUntil)||e.validUntil<=ctx.now)return false;
  try{
    const proof=verify(ctx,e);
    return !!proof&&['issuerId','observedAt','validUntil','authorityRef'].every(k=>(proof[k]??null)===(e[k]??null));
  }catch{return false;}
}
function reasons(ctx,r,{requireVotes=true}={}){
  const why=new Set();
  if(ctx.release?.enabled!==true)why.add('RELEASE_DISABLED');
  if(r.state==='REVOKED')why.add('RELEASE_REVOKED');
  if(requireVotes&&r.state!=='APPROVED')why.add('APPROVALS_PENDING');
  let p=null;
  try{p=authority(ctx,r.projectId);}catch{}
  if(!p||!same(bind(p),r)||!policyOK(p,r.scope))why.add('PROJECT_BINDING_CHANGED');
  if(ctx.release?.enabled===true){
    try{if(!scopePermission(ctx,r))why.add('SCOPE_NOT_PERMITTED');}
    catch{why.add('SCOPE_NOT_PERMITTED');}
  }
  const required=SCOPES[r.scope];
  if(!required||!Array.isArray(r.evidenceIds)||r.evidenceIds.length!==required.length){
    why.add('EVIDENCE_INCOMPLETE');
  }else{
    const records=r.evidenceIds.map(id=>getEvidence(ctx.db,id));
    if(new Set(records.map(x=>x?.kind)).size!==required.length||!required.every(kind=>records.some(x=>x?.kind===kind))||
        new Set(records.map(x=>x?.digest)).size!==required.length)
      why.add('EVIDENCE_INCOMPLETE');
    else if(records.some(e=>!evidenceOK(ctx,e,r)))why.add('EVIDENCE_STALE_OR_UNVERIFIED');
  }
  if(requireVotes&&r.state==='APPROVED'){
    const signed=approvals(ctx.db,r.id);
    if(signed.length!==2||!signed.some(v=>v.role==='owner')||!signed.some(v=>v.role==='reviewer')||
        signed[0].userId===signed[1].userId)why.add('APPROVALS_INCOMPLETE');
  }
  return [...why];
}
function view(ctx,row){
  const why=reasons(ctx,row);
  return {...row,approvals:approvals(ctx.db,row.id),eligible:why.length===0,reasons:why};
}

/** Read-only enforcement helper; no acceptance inferred from missing authority. Invoke again at use time. */
export function isReleaseAllowed(ctx,query){
  try{
    if(ctx.release?.enabled!==true||!query||!key(query.projectId)||!key(query.versionId)||
      !sha(query.buildSha256)||!hasScope(query.scope)||!key(query.destination)||!int(ctx.now))return false;
    const p=authority(ctx,query.projectId);
    if(!p||p.versionId!==query.versionId||p.buildSha256!==query.buildSha256||!policyOK(p,query.scope))return false;
    const row=parse(ctx.db.prepare(`SELECT body FROM gf_release_requests WHERE tenant_id=? AND project_id=? AND owner_epoch=?
      AND version_id=? AND build_sha=? AND scope=? AND destination=? AND state='APPROVED'`)
      .get(p.tenantId,query.projectId,p.ownerEpoch,query.versionId,query.buildSha256,query.scope,query.destination));
    return !!row&&reasons(ctx,row).length===0;
  }catch{return false;}
}

export function handle(ctx,action,body={}){
  const {db,actor,now,fail}=ctx;
  const stop=(code,message,status=409)=>fail(code,message,status);
  if(!actor||!key(actor.userId)||!key(actor.tenantId)||!readRoles.has(actor.role))stop('FORBIDDEN','需要有权的工作室身份。',403);
  if(!body||typeof body!=='object'||Array.isArray(body)||!int(now))stop('BAD_INPUT','放行请求格式无效。',422);
  if(['release.recordEvidence','release.propose','release.approve'].includes(action)&&ctx.release?.enabled!==true)
    stop('RELEASE_DISABLED','放行授权未配置。',403);
  const need=(condition,code,message,status=409)=>{if(!condition)stop(code,message,status);};
  const getProject=(id,write=false)=>{
    need(key(id),'BAD_INPUT','缺少有效项目编号。',422);
    const p=authority(ctx,id);
    need(p&&(write?p.tenantId===actor.tenantId:actorScope(ctx,bind(p))),'NOT_FOUND','项目不可访问。',404);
    return p;
  };
  const requireBuild=(p)=>{
    need(hasBuild(p),'RELEASE_BUILD_REQUIRED','需要有权威终评和人工批准的当前构建。');
    need(key(body.versionId)&&sha(body.buildSha256),'BAD_INPUT','请求需指定版本与构建摘要。',422);
    need(body.versionId===p.versionId&&body.buildSha256===p.buildSha256,'RELEASE_BINDING_MISMATCH','放行须对应当前唯一版本和构建。');
    return bind(p);
  };
  const request=()=>{
    need(key(body.releaseId),'BAD_INPUT','缺少放行编号。',422);
    const r=getRequest(db,body.releaseId);
    need(r,'NOT_FOUND','未找到放行记录。',404);
    const p=getProject(r.projectId);
    need(p.tenantId===r.tenantId&&actorScope(ctx,r),'NOT_FOUND','当前主体无法查看原放行记录。',404);
    return {r,p};
  };
  const atRevision=(row)=>need(int(body.revision)&&row.revision===body.revision,'STALE_REVISION','请读取当前放行修订。');
  const mark=(row,changes)=>{
    const next={...row,...changes,revision:row.revision+1};
    const cas=db.prepare('UPDATE gf_release_requests SET state=?,revision=?,body=? WHERE id=? AND revision=?')
      .run(next.state,next.revision,JSON.stringify(next),next.id,row.revision);
    need(cas.changes===1,'STALE_REVISION','放行记录已变化。');
    return next;
  };
  switch(action){
    case 'release.list':{
      const p=getProject(body.projectId);
      const rows=db.prepare('SELECT body FROM gf_release_requests WHERE tenant_id=? AND project_id=? ORDER BY rowid DESC LIMIT 100')
        .all(p.tenantId,p.id).map(parse);
      const evidence=db.prepare('SELECT body FROM gf_release_evidence WHERE tenant_id=? AND project_id=? ORDER BY rowid DESC LIMIT 200')
        .all(p.tenantId,p.id).map(parse);
      return {releases:rows.map(r=>view(ctx,r)),evidence};
    }
    case 'release.status': return {release:view(ctx,request().r)};
    case 'release.recordEvidence':{
      need(evidenceRoles.has(actor.role),'FORBIDDEN','需要有权记录证据的角色。',403);
      const p=getProject(body.projectId,true),binding=requireBuild(p);
      need(kinds.has(body.kind)&&key(body.destination)&&reference(body.reference)&&sha(body.digest),'BAD_INPUT','需要具体证据类型、目标、引用和摘要。',422);
      const asked={...binding,kind:body.kind,destination:body.destination,reference:body.reference,digest:body.digest};
      let proof=null;try{proof=verify(ctx,asked);}catch{}
      need(proof,'RELEASE_EVIDENCE_UNVERIFIED','没有适用于该绑定的权威证据。',403);
      const old=parse(db.prepare(`SELECT body FROM gf_release_evidence WHERE tenant_id=? AND project_id=? AND owner_epoch=?
        AND version_id=? AND build_sha=? AND kind=? AND destination=? AND digest=?`)
        .get(binding.tenantId,binding.projectId,binding.ownerEpoch,binding.versionId,binding.buildSha256,asked.kind,asked.destination,asked.digest));
      if(old){
        need(old.state==='VERIFIED'&&same(old,asked)&&old.reference===asked.reference&&old.issuerId===proof.issuerId&&
          old.observedAt===proof.observedAt&&old.validUntil===proof.validUntil&&old.authorityRef===(proof.authorityRef??null),
          'RELEASE_EVIDENCE_CONFLICT','同一证据摘要已绑定另一凭据或被撤销。');
        return {evidence:old};
      }
      const e={id:randomUUID(),state:'VERIFIED',...asked,issuerId:proof.issuerId,observedAt:proof.observedAt,validUntil:proof.validUntil,
        authorityRef:proof.authorityRef??null,recordedBy:actor.userId,recordedAt:now};
      db.prepare('INSERT INTO gf_release_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(e.id,e.tenantId,e.projectId,e.ownerEpoch,e.versionId,e.buildSha256,e.kind,e.destination,e.digest,e.state,JSON.stringify(e));
      event(ctx,e,'EVIDENCE_VERIFIED',{id:e.id,kind:e.kind,digest:e.digest,destination:e.destination});
      return {evidence:e};
    }
    case 'release.propose':{
      need(proposerRoles.has(actor.role),'FORBIDDEN','只有负责人的受托操作角色可以提请放行。',403);
      const p=getProject(body.projectId,true),binding=requireBuild(p);
      need(hasScope(body.scope)&&key(body.destination)&&Array.isArray(body.evidenceIds)&&body.evidenceIds.every(key)&&
        new Set(body.evidenceIds).size===body.evidenceIds.length,'BAD_INPUT','需指定独立阶段、目标及匹配的证据记录。',422);
      const required=SCOPES[body.scope];
      need(body.evidenceIds.length===required.length,'EVIDENCE_INCOMPLETE','该阶段的必需证据缺失或多出。');
      need(policyOK(p,body.scope),'RELEASE_QUALITY_REQUIRED','原型或未达到该阶段门槛的构建不能放行。');
      const arr=body.evidenceIds.map(id=>getEvidence(db,id));
      const proposed={id:randomUUID(),...binding,scope:body.scope,destination:body.destination,evidenceIds:[...body.evidenceIds].sort(),
        state:'PENDING',revision:1,proposerId:actor.userId,createdAt:now};
      need(arr.every(e=>e&&evidenceOK(ctx,e,proposed)),'EVIDENCE_STALE_OR_UNVERIFIED','证据不属于同一目标、已撤销或不再可核验。',403);
      need(required.every(kind=>arr.some(e=>e.kind===kind))&&new Set(arr.map(e=>e.digest)).size===required.length,
        'EVIDENCE_INCOMPLETE','该阶段需要不同用途、独立摘要的真实证据。');
      need(scopePermission(ctx,proposed),'SCOPE_NOT_PERMITTED','当前范围与目标没有独立授权。',403);
      const previous=db.prepare(`SELECT id FROM gf_release_requests WHERE tenant_id=? AND project_id=? AND owner_epoch=?
        AND version_id=? AND build_sha=? AND scope=? AND destination=? AND state IN ('PENDING','APPROVED')`)
        .get(p.tenantId,p.id,p.ownerEpoch,p.versionId,p.buildSha256,proposed.scope,proposed.destination);
      need(!previous,'RELEASE_ALREADY_REQUESTED','同版本、阶段与目标已有有效提请。');
      db.prepare('INSERT INTO gf_release_requests VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(proposed.id,p.tenantId,p.id,p.ownerEpoch,p.versionId,p.buildSha256,proposed.scope,proposed.destination,proposed.state,1,JSON.stringify(proposed));
      event(ctx,proposed,'RELEASE_PROPOSED',{id:proposed.id,scope:proposed.scope,destination:proposed.destination});
      return {release:view(ctx,proposed)};
    }
    case 'release.approve':{
      need(['owner','reviewer'].includes(actor.role),'FORBIDDEN','需要负责人或独立复核人。',403);
      const {r,p}=request();need(p.tenantId===actor.tenantId,'FORBIDDEN','只能批准所属租户的放行。',403);
      atRevision(r);need(r.state==='PENDING'&&reason(body.reason),'INVALID_RELEASE_STATE','已核或已撤记录不能再次审批，审批需说明。');
      const blockers=reasons(ctx,r,{requireVotes:false});
      need(blockers.length===0,blockers[0]||'RELEASE_BLOCKED','当前版本、证据或目标已不可放行。',409);
      const samePerson=r.proposerId===actor.userId||p.coderId===actor.userId||
        r.evidenceIds.some(id=>{const e=getEvidence(db,id);return [e.issuerId,e.recordedBy].includes(actor.userId);})||
        approvals(db,r.id).some(v=>v.userId===actor.userId||v.role===actor.role);
      need(!samePerson,'RELEASE_REVIEW_NOT_INDEPENDENT','提请人、建设者、证据方及上一审批人不得兼任此审批。',403);
      const vote={role:actor.role,userId:actor.userId,at:now,reason:body.reason.trim()};
      db.prepare('INSERT INTO gf_release_signatures VALUES(?,?,?,?)').run(r.id,vote.role,vote.userId,JSON.stringify(vote));
      const state=approvals(db,r.id).length===2?'APPROVED':'PENDING';
      const next=mark(r,{state,approvedAt:state==='APPROVED'?now:null});
      event(ctx,next,state==='APPROVED'?'RELEASE_AUTHORIZED':'RELEASE_APPROVAL_RECORDED',{id:r.id,role:actor.role});
      return {release:view(ctx,next)};
    }
    case 'release.revoke':{
      need(['owner','auditor'].includes(actor.role),'FORBIDDEN','只有负责人或获权审计员可撤销。',403);
      const {r}=request();
      atRevision(r);need(r.state!=='REVOKED'&&reason(body.reason),'INVALID_RELEASE_STATE','缺撤回理由或已撤销。');
      const next=mark(r,{state:'REVOKED',revocation:{at:now,by:actor.userId,reason:body.reason.trim()}});
      event(ctx,next,'RELEASE_REVOKED',{id:r.id});
      return {release:view(ctx,next)};
    }
    case 'release.revokeEvidence':{
      need(['owner','auditor'].includes(actor.role),'FORBIDDEN','只有负责人或获权审计员可撤销证据。',403);
      need(key(body.evidenceId),'BAD_INPUT','缺证据编号。',422);
      const e=getEvidence(db,body.evidenceId);need(e,'NOT_FOUND','没有该证据。',404);
      const p=getProject(e.projectId);
      need(p.tenantId===e.tenantId&&actorScope(ctx,e),'NOT_FOUND','当前主体无法访问原证据。',404);
      need(e.state!=='REVOKED'&&reason(body.reason),'INVALID_RELEASE_STATE','缺撤回理由或证据已撤销。');
      const next={...e,state:'REVOKED',revocation:{at:now,by:actor.userId,reason:body.reason.trim()}};
      db.prepare('UPDATE gf_release_evidence SET state=?,body=? WHERE id=?').run(next.state,JSON.stringify(next),next.id);
      event(ctx,next,'EVIDENCE_REVOKED',{id:e.id});
      return {evidence:next};
    }
    default: stop('NOT_FOUND','未知放行动作。',404);
  }
}
