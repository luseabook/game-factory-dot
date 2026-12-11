import {randomUUID} from 'node:crypto';
import {makeCampaignPlan,verifyCampaignReceipt} from '../commercial-autoqa/campaign.mjs';
import {canonical,digest,isId,isHash} from '../commercial-autoqa/plan.mjs';

const readers=new Set(['owner','operator','reviewer','worker','auditor']);
const planners=new Set(['owner','operator','reviewer']);
const submitters=new Set([...planners,'worker']);
const states=new Set(['PASS_FOR_REVIEW','REWORK_RECOMMENDED','RETRY_INFRA','NEEDS_ATTENTION']);
const parse=JSON.parse;
export function install(db){
  db.exec(`CREATE TABLE IF NOT EXISTS gf_campaign_reviews(
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, epoch INTEGER NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL,
    build TEXT NOT NULL, artifact TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'NEEDS_CAPTURE',
    report TEXT, receipt TEXT, receipt_hash TEXT, created INTEGER NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3), parent TEXT UNIQUE REFERENCES gf_campaign_reviews(id),
    UNIQUE(tenant,epoch,project,version,build,attempt)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS gf_campaign_no_delete BEFORE DELETE ON gf_campaign_reviews
    BEGIN SELECT RAISE(ABORT,'campaign evidence is retained'); END;
  CREATE TRIGGER IF NOT EXISTS gf_campaign_sealed BEFORE UPDATE ON gf_campaign_reviews
    WHEN OLD.state<>'NEEDS_CAPTURE' OR NEW.state='NEEDS_CAPTURE'
      OR NEW.id<>OLD.id OR NEW.tenant<>OLD.tenant OR NEW.epoch<>OLD.epoch OR NEW.project<>OLD.project OR NEW.version<>OLD.version
      OR NEW.build<>OLD.build OR NEW.artifact<>OLD.artifact OR NEW.plan<>OLD.plan OR NEW.created<>OLD.created OR NEW.attempt<>OLD.attempt OR NEW.parent IS NOT OLD.parent
    BEGIN SELECT RAISE(ABORT,'campaign evidence immutable'); END;`);
}
const row=(db,id)=>db.prepare('SELECT * FROM gf_campaign_reviews WHERE id=?').get(id);
const view=(x,full=true)=>({id:x.id,state:x.state,projectId:x.project,versionId:x.version,buildSha256:x.build,artifactId:x.artifact,attempt:x.attempt,parentRunId:x.parent,
  ...(full?{plan:parse(x.plan),report:x.report?parse(x.report):null}:{})});
export function lookupReport(db,id){
  const x=isId(id)?row(db,id):null;
  if(!x||!x.report||!x.receipt||digest(parse(x.receipt))!==x.receipt_hash)return null;
  const report=parse(x.report),plan=parse(x.plan);
  return report.runId===x.id&&report.status===x.state&&report.sourceDigest===plan.sourceDigest&&
    canonical(report.binding)===canonical(plan.binding)?report:null;
}
function authorized(ctx,p,runId){
  const x=isId(runId)?row(ctx.db,runId):null;
  if(!x||x.tenant!==p.tenantId||x.project!==p.id||x.epoch!==p.ownerEpoch)ctx.fail('CAMPAIGN_NOT_FOUND','未找到本工作室战役采证。',404);
  return x;
}
function bindingFor(p){
  return {projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,
    rulesetId:p.rulesetId,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch};
}
function insert(ctx,binding,src,parent=null){
  const id=randomUUID(), now=ctx.now;
  const plan=makeCampaignPlan({binding,campaign:src.campaign,runId:id,createdAt:now});
  if(parent){
    const previous=parse(parent.plan);
    const experiment=({runId,createdAt,...fixed})=>fixed;
    if(canonical(experiment(previous))!==canonical(experiment(plan)))ctx.fail('CAMPAIGN_NOT_READY','重采不得改动锁定的关卡、种子、阈值或策略。',409);
  }
  ctx.db.prepare('INSERT INTO gf_campaign_reviews(id,tenant,epoch,project,version,build,artifact,plan,created,attempt,parent) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,binding.tenantId,binding.ownerEpoch,binding.projectId,binding.versionId,binding.buildSha256,binding.artifactId,
      canonical(plan),now,(parent?.attempt??0)+1,parent?.id??null);
  return {run:view(row(ctx.db,id))};
}
function sourceFor(ctx,p){
  const binding=bindingFor(p);
  if(p.state!=='QUALITY_PENDING'||!isHash(p.campaignSha256)||!isHash(p.buildSha256)||!isId(p.artifactId))
    ctx.fail('CAMPAIGN_NOT_READY','需要进入独立终评的当前签名战役版本。',409);
  const src=ctx.resolveCampaignSource?.(binding);
  if(!src?.campaign||digest(src.campaign)!==p.campaignSha256)
    ctx.fail('CAMPAIGN_UNVERIFIED','签名包不匹配所选战役。',409);
  return {binding,src};
}
export function handle(ctx,action,b={}){
  const {db,actor,now,fail}=ctx;
  if(!readers.has(actor?.role))fail('FORBIDDEN','没有战役采证访问权。',403);
  const p=isId(b.projectId)?ctx.resolveProject?.(b.projectId):null;
  if(!p||p.tenantId!==actor.tenantId)fail('CAMPAIGN_NOT_FOUND','没有同工作室的项目。',404);
  if(action==='campaign.list')return {runs:db.prepare('SELECT * FROM gf_campaign_reviews WHERE project=? AND tenant=? AND epoch=? ORDER BY created DESC,attempt DESC LIMIT 20')
    .all(p.id,p.tenantId,p.ownerEpoch).map(x=>view(x,false))};
  if(action==='campaign.create'){
    if(!planners.has(actor.role))fail('FORBIDDEN','没有创建战役采证计划的权限。',403);
    if(b.versionId!==p.versionId||b.buildSha256!==p.buildSha256||b.artifactId!==p.artifactId)
      fail('CAMPAIGN_NOT_READY','选择当前版本和确切的签名包。',409);
    const {binding,src}=sourceFor(ctx,p);
    const already=db.prepare('SELECT * FROM gf_campaign_reviews WHERE project=? AND tenant=? AND epoch=? AND version=? AND build=?')
      .get(p.id,p.tenantId,p.ownerEpoch,p.versionId,p.buildSha256);
    if(already)return {run:view(already)};
    return insert(ctx,binding,src);
  }
  const x=authorized(ctx,p,b.runId);
  if(action==='campaign.get')return {run:view(x)};
  if(action==='campaign.retry'){
    if(!planners.has(actor.role))fail('FORBIDDEN','没有重采权限。',403);
    if(x.state!=='RETRY_INFRA'||x.attempt>=3||db.prepare('SELECT 1 FROM gf_campaign_reviews WHERE parent=?').get(x.id))
      fail('CAMPAIGN_RETRY_NOT_ALLOWED','仅可对已认证设施故障进行同包有限重采。',409);
    const {binding,src}=sourceFor(ctx,p);
    return insert(ctx,binding,src,x);
  }
  if(action==='campaign.evidence'){
    if(!lookupReport(db,x.id))fail('CAMPAIGN_NOT_FOUND','本作业没有已验签的采证。',404);
    return {receipt:parse(x.receipt)};
  }
  if(action!=='campaign.submit')fail('NOT_FOUND','未知战役采证动作。',404);
  if(!submitters.has(actor.role))fail('FORBIDDEN','没有提交独立签名证据的权限。',403);
  const {binding}=sourceFor(ctx,p),plan=parse(x.plan);
  if(canonical(plan.binding)!==canonical(binding)||x.state!=='NEEDS_CAPTURE')
    fail('CAMPAIGN_NOT_READY','当前构建或采证状态已变化。',409);
  const verificationKey=ctx.resolveAutoQaVerificationKey?.(b.receipt?.signature?.keyId,binding)??ctx.autoQaVerificationKey;
  let report;
  try{report=verifyCampaignReceipt(b.receipt,{plan,verificationKey,now});}catch{}
  if(!report||!states.has(report.status)||report.runId!==x.id||report.sourceDigest!==plan.sourceDigest||
     canonical(report.binding)!==canonical(binding)||!isHash(report.evidenceSha256)||!isHash(report.receiptSha256))
    fail('CAMPAIGN_CAPTURE_UNVERIFIED','找不到对应已锁定战役的可信签名采证。',422);
  if(db.prepare("UPDATE gf_campaign_reviews SET report=?,receipt=?,receipt_hash=?,state=? WHERE id=? AND state='NEEDS_CAPTURE'")
    .run(canonical(report),canonical(b.receipt),digest(b.receipt),report.status,x.id).changes!==1)
    fail('CAMPAIGN_NOT_READY','采证已经完成。',409);
  return {run:view(row(db,x.id))};
}
