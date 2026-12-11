import {createPublicKey,randomUUID} from 'node:crypto';
import * as engine from '../blueprint-engine/index.mjs';
const {BLUEPRINT_RULESET_ID,validateBlueprint,compileBlueprint,verifyArtifact,simulateBlueprint,legalBlueprintActions}=engine;
import {hash,keySafe,digestSafe} from '../commercial-platform/index.mjs';

const compilerId='declarative-blueprint-h5-v1';
const artifactFilename='blueprint-h5-manifest.json';
const readRole=new Set(['owner','operator','reviewer','auditor']);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const canon=v=>JSON.stringify(canonical(v));
const stable=v=>hash(canon(v));
export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS comm_blueprints(
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      source_digest TEXT NOT NULL, build_sha TEXT NOT NULL, envelope_sha TEXT NOT NULL,
      blueprint TEXT NOT NULL, manifest TEXT NOT NULL, signature TEXT NOT NULL, files TEXT NOT NULL, provenance TEXT NOT NULL,
      actor TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(project,version,owner_epoch)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS comm_blueprints_immutable_update BEFORE UPDATE ON comm_blueprints
      BEGIN SELECT RAISE(ABORT,'immutable compiled Blueprint'); END;
    CREATE TRIGGER IF NOT EXISTS comm_blueprints_immutable_delete BEFORE DELETE ON comm_blueprints
      BEGIN SELECT RAISE(ABORT,'immutable compiled Blueprint'); END;
  `);
}
function sourceValue(raw){
  const campaign=Array.isArray(raw?.levels)?engine.validateCampaign(raw):null;
  const blueprint=campaign?campaign.levels[0].blueprint:validateBlueprint(raw);
  return {sourceDigest:stable(campaign??blueprint),launchDigest:stable(blueprint),blueprint,campaign,rulesetId:BLUEPRINT_RULESET_ID};
}
function scopedProbe(bp,buildSha256){
  const options=bp.family==='route-choice'?['direct','detour']:['left','right'];
  const winners=new Map();
  for(let i=0;i<96&&winners.size<2;i++){
    const seed=(bp.seed+i)>>>0;
    const prefix=bp.family==='route-choice'&&i%2?['direct']:[];
    const initial=simulateBlueprint(bp,{seed,inputs:prefix});
    if(initial.completed)continue;
    const paths=options.map(choice=>({choice,outcome:simulateBlueprint(bp,{seed,inputs:[...prefix,choice]})}));
    if(paths[0].outcome.score===paths[1].outcome.score)continue;
    const best=paths[0].outcome.score>paths[1].outcome.score?paths[0]:paths[1];
    // The contextual policy reads only displayed state, never the trial outcomes.
    const visibleChoice=bp.family==='route-choice'
      ? (initial.offer.blocked&&initial.energy>=initial.offer.detourCost?'detour':'direct')
      : options.map(action=>{
          const lane=Math.max(0,Math.min(bp.rules.lanes-1,initial.lane+(action==='left'?-1:1)));
          return {action,risk:lane===initial.offer.hazard?2:lane===initial.offer.collect?0:1};
        }).sort((a,b)=>a.risk-b.risk)[0].action;
    if(visibleChoice!==best.choice||winners.has(best.choice))continue;
    const record=(choice,outcome,kind)=>({choice,progress:outcome.score-initial.score,
      evidenceSha256:stable({seed,prefix,choice,kind,outcome})});
    const observed=simulateBlueprint(bp,{seed,inputs:[...prefix,visibleChoice]});
    winners.set(best.choice,{id:'case-'+(winners.size+1),seed,initialSha256:stable(initial),
      controlsSha256:stable({budget:1,options,prefix}),expected:best.choice,
      fixed:paths.map(p=>record(p.choice,p.outcome,'fixed')),
      adaptive:record(visibleChoice,observed,'policy-using-visible-state')});
  }
  if(winners.size!==2)return null;
  return {artifactSha256:buildSha256,reference:'local:deterministic-blueprint-branch-probe-v1',options,scenarios:[...winners.values()]};
}
function publicRow(row){
  const {blueprint}=sourceValue(JSON.parse(row.blueprint)), manifest=JSON.parse(row.manifest), provenance=JSON.parse(row.provenance);
  return {id:row.id,artifactId:row.id,projectId:row.project,versionId:row.version,ownerEpoch:row.owner_epoch,
    buildSha256:row.build_sha,sourceDigest:row.source_digest,rulesetId:BLUEPRINT_RULESET_ID,
    envelopeSha256:row.envelope_sha,filename:artifactFilename,family:blueprint.family,
    manifest,signature:JSON.parse(row.signature),provenance,compiledAt:row.created};
}
function ownedProject(ctx,b){
  if(!keySafe(b.projectId))ctx.fail('BAD_INPUT','需要项目 ID',422);
  const p=ctx.resolveProject?.(b.projectId);
  if(!p||p.tenantId!==ctx.actor.tenantId)ctx.fail('NOT_FOUND','未找到当前租户项目',404);
  return p;
}
function codec(row){
  return { manifest:JSON.parse(row.manifest), signature:JSON.parse(row.signature),
    files:Object.fromEntries(Object.entries(JSON.parse(row.files)).map(([k,v])=>[k,Buffer.from(v,'base64')])) };
}
function packed(row){return canon({format:'game-factory-signed-h5-package-v1',manifest:JSON.parse(row.manifest),signature:JSON.parse(row.signature),files:JSON.parse(row.files)});}
function record(ctx,p,artifactId){
  if(!keySafe(artifactId))ctx.fail('BAD_INPUT','需要制品 ID',422);
  const row=ctx.db.prepare('SELECT * FROM comm_blueprints WHERE id=? AND project=? AND tenant=? AND version=? AND owner_epoch=?').get(artifactId,p.id,p.tenantId,p.versionId,p.ownerEpoch);
  if(!row)ctx.fail('NOT_FOUND','当前版本没有此制品',404);
  return row;
}
export function verifiedArtifact(ctx,request){
  const spec=typeof request==='string'?{artifactId:request}:request;
  if(!spec||!keySafe(spec.artifactId)||!ctx.blueprintVerificationKey)return null;
  const {db,actor}=ctx;
  const row=db.prepare('SELECT * FROM comm_blueprints WHERE id=? AND tenant=?').get(spec.artifactId,actor.tenantId);
  if(!row)return null;
  const p=ctx.resolveProject?.(row.project);
  if(!p||p.tenantId!==actor.tenantId||p.ownerEpoch!==row.owner_epoch||p.versionId!==row.version||
      (spec.projectId&&spec.projectId!==p.id)||(spec.versionId&&spec.versionId!==p.versionId)||(spec.ownerEpoch!==undefined&&spec.ownerEpoch!==p.ownerEpoch)||
      (spec.candidateId&&spec.candidateId!==p.candidateId))return null;
  const pack=codec(row),source=JSON.parse(row.blueprint), facts=sourceValue(source);
  if(!verifyArtifact(pack,{verificationKey:ctx.blueprintVerificationKey})||hash(packed(row))!==row.envelope_sha||pack.manifest.buildSha256!==row.build_sha||facts.sourceDigest!==row.source_digest||
    pack.manifest.blueprintSha256!==facts.launchDigest||
    (facts.campaign?pack.manifest.campaign?.sha256!==facts.sourceDigest:pack.manifest.campaign?.sha256!==undefined))return null;
  const ev=JSON.parse(row.provenance);
  return {artifactId:row.id,jobId:row.id,state:'SUCCEEDED',kind:'SAFE_BLUEPRINT_COMPILE',artifactBound:true,
    tenantId:p.tenantId,projectId:p.id,versionId:p.versionId,ownerEpoch:p.ownerEpoch,candidateId:p.candidateId,
    buildSha256:row.build_sha,sourceDigest:row.source_digest,rulesetId:facts.rulesetId,evidenceSha256:stable(ev),compilerId,
    signatureKeyId:pack.signature.keyId,...(facts.campaign?{campaignSha256:facts.sourceDigest,campaignLevelCount:facts.campaign.levels.length,campaign:pack.manifest.campaign}:{}),automatedChecks:ev.automatedChecks,completedBy:row.actor,
    ...(ev.proof?{proof:ev.proof,proofEvidenceSha256:stable(ev.proof)}:{})};
}
export function getVerifiedPackage(ctx,p,id){
  const verified=verifiedArtifact(ctx,{artifactId:id,projectId:p.id,versionId:p.versionId,ownerEpoch:p.ownerEpoch});
  if(!verified||verified.buildSha256!==p.buildSha256)return null;
  const row=record(ctx,p,id);
  const value=Buffer.from(packed(row),'utf8');
  return {filename:artifactFilename,sha256:row.envelope_sha,base64:value.toString('base64')};
}
export function verifyDeliverable(ctx,artifact){
  const {project:p,kind,filename,sha256,bytes}=artifact;
  if(kind!=='PLAYABLE_PACKAGE'||filename!==artifactFilename||!Buffer.isBuffer(bytes))return false;
  const row=ctx.db.prepare('SELECT id FROM comm_blueprints WHERE project=? AND version=? AND tenant=? AND owner_epoch=?').get(p.id,p.versionId,p.tenantId,p.ownerEpoch);
  if(!row)return false;
  const pack=getVerifiedPackage(ctx,p,row.id);
  return !!pack&&pack.sha256===sha256&&Buffer.from(pack.base64,'base64').equals(bytes);
}
export function handle(ctx,action,b){
  if(!readRole.has(ctx.actor.role))ctx.fail('FORBIDDEN','此角色不能访问玩法蓝图',403);
  const p=ownedProject(ctx,b);
  if(action==='blueprint.list')return {artifacts:ctx.db.prepare('SELECT * FROM comm_blueprints WHERE project=? AND version=? AND tenant=? AND owner_epoch=? ORDER BY created DESC LIMIT 25').all(p.id,p.versionId,p.tenantId,p.ownerEpoch).map(publicRow)};
  if(action==='blueprint.get')return {artifact:publicRow(record(ctx,p,b.artifactId))};
  if(action==='blueprint.attach_delivery'){
    if(ctx.actor.role!=='owner')ctx.fail('FORBIDDEN','仅项目所有者可登记待交付制品',403);
    const pack=getVerifiedPackage(ctx,p,b.artifactId);
    if(!pack||typeof ctx.registerDelivery!=='function')ctx.fail('INVALID_STATE','构建的可信交付桥不可用',409);
    return ctx.registerDelivery({projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,kind:'PLAYABLE_PACKAGE',...pack});
  }
  if(action!=='blueprint.register')ctx.fail('NOT_FOUND','未知玩法蓝图操作',404);
  if(!['owner','operator'].includes(ctx.actor.role))ctx.fail('FORBIDDEN','需工作室负责人或制作者',403);
  if(b.versionId!==p.versionId||b.revision!==p.revision)ctx.fail('STALE_REVISION','选择当前版本和修订号',409);
  if(!['GRAYBOX_PENDING','LEDGER_PENDING','BUILD_PENDING'].includes(p.state))ctx.fail('INVALID_STATE','当前项目不能登记新蓝图制品',409);
  if(!ctx.blueprintSigningKey)ctx.fail('BLUEPRINT_DISABLED','未配置构建签名密钥',409);
  if(ctx.db.prepare('SELECT 1 FROM comm_blueprints WHERE project=? AND version=? AND owner_epoch=?').get(p.id,p.versionId,p.ownerEpoch))ctx.fail('ARTIFACT_IMMUTABLE','本版本已有已锁定制品；改动需要新版本',409);
  const sources=[b.blueprint,b.gatewayJobId,b.contentPlanId].filter(x=>x!==undefined);
  if(sources.length!==1||(b.campaign!==undefined&&typeof b.campaign!=='boolean')||
     (b.campaign===true?b.contentPlanId===undefined||b.levelId!==undefined:(b.contentPlanId===undefined)!==(b.levelId===undefined)))ctx.fail('BAD_INPUT','只能选原始蓝图、完整制作方案关卡或已完成的网关作业之一',422);
  let provided=b.blueprint, declaredCampaign=null,sourceGateway=null,sourceContent=null;
  if(b.contentPlanId!==undefined){
    const planned=ctx.resolveContentInput?.({projectId:p.id,versionId:p.versionId,contentPlanId:b.contentPlanId,levelId:b.levelId,campaign:b.campaign===true});
    if(!planned?.blueprint||(b.campaign===true&&!planned.campaign))ctx.fail('CONTENT_PLAN_UNVERIFIED','制作方案未绑定当前项目关卡和版本',409);
    provided=planned.blueprint;declaredCampaign=b.campaign===true?planned.campaign:null;sourceGateway=planned.sourceGateway;
    sourceContent={planId:planned.planId,planSha256:planned.planSha256,...(declaredCampaign?{campaign:true,levels:declaredCampaign.levels.map(x=>x.id)}:{levelId:planned.levelId}),proposalSha256:planned.proposalSha256};
  }
  if(b.gatewayJobId!==undefined){
    const j=keySafe(b.gatewayJobId)?ctx.db.prepare("SELECT * FROM comm_gateway_jobs WHERE id=? AND tenant=? AND state='SUCCEEDED' AND purpose='CONCEPT'").get(b.gatewayJobId,p.tenantId):null;
    if(!j||!j.result||hash(j.result)!==j.result_sha)ctx.fail('GATEWAY_RESULT_UNVERIFIED','网关作业未成功或结果摘要不匹配',409);
    const body=JSON.parse(j.result);provided=body.blueprint??body;sourceGateway={id:j.id,sha256:j.result_sha};
  }
  let facts;try{facts=sourceValue(declaredCampaign??provided);}catch(e){ctx.fail('BLUEPRINT_INVALID',String(e.message).slice(0,240),422);}
  const bp=facts.blueprint;
  let pack;try{pack=facts.campaign?engine.compileCampaign(facts.campaign,{signingKey:ctx.blueprintSigningKey}):compileBlueprint(bp,{signingKey:ctx.blueprintSigningKey});}catch(e){ctx.fail('BLUEPRINT_COMPILER_FAILED','编译器无法生成确定性制品',409);}
  const verification=ctx.blueprintVerificationKey??createPublicKey(ctx.blueprintSigningKey);
  if(!pack||!digestSafe(pack.manifest?.buildSha256)||pack.manifest.blueprintSha256!==facts.launchDigest||(facts.campaign&&pack.manifest.campaign?.sha256!==facts.sourceDigest)||!verifyArtifact(pack,{verificationKey:verification}))ctx.fail('BLUEPRINT_COMPILER_FAILED','制品签名校验失败',409);
  const max=64;
  const input=[];
  let replayA=simulateBlueprint(bp,{seed:bp.seed,inputs:input});
  while(!replayA.completed&&input.length<max){const next=legalBlueprintActions(bp,replayA)[0];if(!next)break;input.push(next);replayA=simulateBlueprint(bp,{seed:bp.seed,inputs:input});}
  const replayB=simulateBlueprint(bp,{seed:bp.seed,inputs:input});
  if(!equal(replayA,replayB))ctx.fail('BLUEPRINT_COMPILER_FAILED','固定种子的重放结果不一致',409);
  const files=Object.fromEntries(Object.entries(pack.files).map(([k,v])=>[k,Buffer.from(v).toString('base64')]));
  const ev={compilerId,sourceDigest:facts.sourceDigest,rulesetId:facts.rulesetId,buildSha256:pack.manifest.buildSha256,
    automatedChecks:{schemaValidated:true,artifactSignatureVerified:true,deterministicReplay:true},
    replaySha256:stable(replayA),proof:(['route-choice','dodge-collect'].includes(bp.family)?scopedProbe(bp,pack.manifest.buildSha256):engine.deriveBlueprintProbe?.(bp,pack.manifest.buildSha256)??null),sourceGateway,sourceContent,scope:'INTERNAL_H5_BUILD_ONLY'};
  const envelope=canon({format:'game-factory-signed-h5-package-v1',manifest:pack.manifest,signature:pack.signature,files});
  if(Buffer.byteLength(envelope)>2*1024*1024)ctx.fail('BLUEPRINT_COMPILER_FAILED','制品超过可交付大小限制',409);
  const id=randomUUID();
  ctx.db.prepare('INSERT INTO comm_blueprints VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,p.tenantId,p.id,p.versionId,p.ownerEpoch,facts.sourceDigest,pack.manifest.buildSha256,hash(envelope),canon(facts.campaign??bp),canon(pack.manifest),canon(pack.signature),canon(files),canon(ev),ctx.actor.userId,ctx.now);
  return {artifact:publicRow(record(ctx,p,id))};
}

/** Internal QA bridge; never served to an unauthenticated preview recipient. */
export function verifiedBlueprintSource(ctx,request) {
  const v=verifiedArtifact(ctx,request);
  if(!v||v.buildSha256!==request.buildSha256||v.rulesetId!==request.rulesetId)return null;
  const row=ctx.db.prepare('SELECT blueprint FROM comm_blueprints WHERE id=? AND tenant=?').get(v.artifactId,ctx.actor.tenantId);
  if(!row)return null;
  const facts=sourceValue(JSON.parse(row.blueprint));
  return {artifact:v,blueprint:facts.blueprint,...(facts.campaign?{campaign:facts.campaign}:{})};
}
