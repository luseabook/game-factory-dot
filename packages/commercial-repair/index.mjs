import { randomUUID } from 'node:crypto';
import { validateBlueprint } from '../blueprint-engine/index.mjs';
import { CAPTURE_SCOPE,digest,canonical,evaluateCapture,expectedReplay,isHash,isId,isObject,same,sameBinding,validatePlan } from '../commercial-autoqa/plan.mjs';
import { verifyReceipt } from '../commercial-autoqa/receipt.mjs';

export const REPAIR_RULESET_ID='factory-repair-v1';
export const MAX_REPAIR_ATTEMPTS=2;
export const REPAIR_SCOPE='DETERMINISTIC_PREFLIGHT_ONLY';
export const actions=Object.freeze(['repair.propose','repair.get','repair.list']);
const proposalRoles=new Set(['owner','operator']);
const readRoles=new Set(['owner','operator','reviewer','auditor']);
const states=new Set(['QUALITY_PENDING','REWORK_REQUIRED']);
const modes=new Set(['READY_FOR_NEW_REVIEW','MANUAL_REVIEW_REQUIRED','NO_IMPROVEMENT']);
const hardStops=new Set(['RUNTIME_ERROR','REPLAY_MISMATCH','IDLE_ADVANCES','AUDIO_REPLAY_MISMATCH']);
const sql=(ctx,s)=>ctx.db.prepare(s);
const fail=(ctx,code,message,status=409)=>ctx.fail(code,message,status);
const readJson=(ctx,value)=>{try{return JSON.parse(value);}catch{fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Stored repair evidence is unreadable');}};

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_repair_proposals (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0),
      old_version_id TEXT NOT NULL,capture_id TEXT NOT NULL,capture_sha TEXT NOT NULL,attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 2),
      payload TEXT NOT NULL,payload_sha TEXT NOT NULL,actor_id TEXT NOT NULL,created_at INTEGER NOT NULL,
      UNIQUE(tenant_id,project_id,owner_epoch,old_version_id),UNIQUE(tenant_id,project_id,owner_epoch,capture_id),
      UNIQUE(tenant_id,project_id,owner_epoch,attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_repair_links (
      proposal_id TEXT PRIMARY KEY REFERENCES gf_repair_proposals(id),tenant_id TEXT NOT NULL,project_id TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL,version_id TEXT NOT NULL,artifact_id TEXT NOT NULL,build_sha TEXT NOT NULL,source_sha TEXT NOT NULL,
      seed_manifest TEXT NOT NULL,actor_id TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(tenant_id,project_id,owner_epoch,version_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_repair_proposal_frozen_update BEFORE UPDATE ON gf_repair_proposals BEGIN SELECT RAISE(ABORT,'immutable repair proposal'); END;
    CREATE TRIGGER IF NOT EXISTS gf_repair_proposal_frozen_delete BEFORE DELETE ON gf_repair_proposals BEGIN SELECT RAISE(ABORT,'immutable repair proposal'); END;
    CREATE TRIGGER IF NOT EXISTS gf_repair_link_frozen_update BEFORE UPDATE ON gf_repair_links BEGIN SELECT RAISE(ABORT,'immutable repair lineage'); END;
    CREATE TRIGGER IF NOT EXISTS gf_repair_link_frozen_delete BEFORE DELETE ON gf_repair_links BEGIN SELECT RAISE(ABORT,'immutable repair lineage'); END;
  `);
}

function actor(ctx,allowed){
  if(!ctx.actor||!isId(ctx.actor.tenantId)||!isId(ctx.actor.userId)||!allowed.has(ctx.actor.role))fail(ctx,'FORBIDDEN','Authenticated repair role required',403);
  if(!Number.isSafeInteger(ctx.now)||ctx.now<0)fail(ctx,'REPAIR_CLOCK_UNAVAILABLE','Authoritative clock required',503);
}
function project(ctx,b,write=false){
  if(!isObject(b)||!isId(b.projectId))fail(ctx,'BAD_INPUT','A project ID is required',422);
  const p=ctx.resolveProject?.(b.projectId);
  if(!p||p.id!==b.projectId||p.tenantId!==ctx.actor.tenantId||!Number.isSafeInteger(p.ownerEpoch)||p.ownerEpoch<1)fail(ctx,'NOT_FOUND','Repair project not found for this tenant',404);
  if(write&&(!Number.isSafeInteger(b.revision)||b.revision!==p.revision||(b.versionId!==undefined&&b.versionId!==p.versionId)))
    fail(ctx,'REPAIR_STALE_VERSION','Refresh the current repair version and revision');
  return p;
}
const ownedProposal=(ctx,p,id)=>isId(id)?sql(ctx,'SELECT * FROM gf_repair_proposals WHERE id=? AND tenant_id=? AND project_id=? AND owner_epoch=?').get(id,p.tenantId,p.id,p.ownerEpoch):null;
function decoded(ctx,row){
  if(!row)fail(ctx,'NOT_FOUND','Repair proposal not available',404);
  const p=readJson(ctx,row.payload);
  if(p.id!==row.id||p.binding.versionId!==row.old_version_id||p.capture.runId!==row.capture_id||p.capture.receiptSha256!==row.capture_sha||p.attempt!==row.attempt||!modes.has(p.status)||digest(p)!==row.payload_sha)
    fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Repair proposal integrity could not be verified');
  return p;
}
function linkOf(ctx,id){
  const row=sql(ctx,'SELECT version_id,artifact_id,build_sha,source_sha,seed_manifest,created_at FROM gf_repair_links WHERE proposal_id=?').get(id);
  return row?{versionId:row.version_id,artifactId:row.artifact_id,buildSha256:row.build_sha,sourceDigest:row.source_sha,seeds:readJson(ctx,row.seed_manifest),createdAt:row.created_at}:null;
}

function currentCapture(ctx,p,runId){
  if(!isId(runId))fail(ctx,'BAD_INPUT','A signed AutoQA run ID is required',422);
  const row=sql(ctx,'SELECT * FROM gf_autoqa_runs WHERE id=? AND tenant_id=? AND project_id=? AND owner_epoch=? AND version_id=?').get(runId,p.tenantId,p.id,p.ownerEpoch,p.versionId);
  if(!row||row.state!=='REWORK_RECOMMENDED'||!row.receipt||!row.report)fail(ctx,'REPAIR_NO_VERIFIED_FAILURE','A signed actionable failure for the current version is required');
  let plan,evidence,report,verified;
  try{
    plan=validatePlan(JSON.parse(row.plan));evidence=JSON.parse(row.receipt);report=JSON.parse(row.report);
    if(!isObject(report))throw Error('Malformed retained report');
    const key=ctx.resolveAutoQaVerificationKey?.(evidence.signature?.keyId,plan.binding)??ctx.autoQaVerificationKey;
    verified=verifyReceipt(evidence,{plan,verificationKey:key,now:ctx.now});
  }catch{fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Original independent AutoQA evidence did not re-verify');}
  const binding={tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId:p.rulesetId};
  if(!sameBinding(binding,plan.binding)||row.artifact_id!==binding.artifactId||row.build_sha!==binding.buildSha256||row.ruleset_id!==binding.rulesetId||
    plan.runId!==runId||report.runId!==runId||report.scope!==CAPTURE_SCOPE||report.status!=='REWORK_RECOMMENDED'||
    !sameBinding(report.binding,plan.binding)||report.planSha256!==digest(plan)||report.sourceDigest!==plan.sourceDigest||
    report.evidenceSha256!==verified.evidenceSha256||report.receiptSha256!==verified.receiptSha256||
    verified.manifest.kind!=='CHROMIUM_CAPTURE'||verified.manifest.failure!==null)
    fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Signed failure does not bind the active project, owner, version, package and rules');
  let recomputed=evaluateCapture(plan,verified.manifest.runs);
  const audio=verified.audio;
  if(audio?.status==='REWORK_RECOMMENDED')recomputed={...recomputed,status:'REWORK_RECOMMENDED',
    failureCodes:[...new Set([...recomputed.failureCodes,...audio.failureCodes])],findings:[...recomputed.findings,...audio.findings]};
  else if(audio?.status==='RETRY_INFRA'&&recomputed.status!=='REWORK_RECOMMENDED')recomputed={...recomputed,status:'RETRY_INFRA'};
  if((report.audio!==undefined&&report.audio!==null&&!same(report.audio,audio))||(plan.audioRequired===true&&!audio))
    fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Stored audio findings do not match independently verified bytes');
  if(recomputed.status!=='REWORK_RECOMMENDED'||!same(recomputed.failureCodes,report.failureCodes)||!same(recomputed.findings,report.findings)||!same(recomputed.metrics,report.metrics))
    fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Stored findings do not match the signed browser observations');
  const trusted=ctx.resolveRepairBlueprint?.(binding);
  let blueprint;
  try{blueprint=validateBlueprint(trusted?.blueprint);}catch{fail(ctx,'REPAIR_SOURCE_UNVERIFIED','Original compiled blueprint was not independently authenticated');}
  if(trusted.artifact?.artifactBound!==true||!sameBinding(trusted.artifact,binding)||trusted.artifact.sourceDigest!==plan.sourceDigest||digest(blueprint)!==plan.sourceDigest||!same(blueprint,plan.blueprint))
    fail(ctx,'REPAIR_SOURCE_UNVERIFIED','Authenticated original blueprint does not match the signed capture plan');
  const ledger=productionVersion(ctx,p).fields.ledger;
  if(!ledger||ledger.sourceDigest!==plan.sourceDigest||!Array.isArray(ledger.seeds)||!same(ledger.seeds.map(x=>x?.seed??null),plan.seeds))
    fail(ctx,'REPAIR_SEEDS_CHANGED','The signed experiment must match the locked producer ledger exactly');
  return {blueprint,plan,report,verified,recomputed};
}

function sourceFacts(run){
  const first=run.trace.find(step=>step.visible.progress>run.initial.progress);
  return {won:run.terminal.result?.won===true,netProgress:run.terminal.progress-run.initial.progress,firstProgressTurn:first?.visible.turn??null};
}
function distance(offer){
  if(!offer?.crates?.length||!offer.goals?.length)return Infinity;
  const w=offer.width;
  const manhattan=(a,b)=>Math.abs(a%w-b%w)+Math.abs(Math.floor(a/w)-Math.floor(b/w));
  return offer.crates.reduce((sum,cell)=>sum+Math.min(...offer.goals.map(goal=>manhattan(cell,goal))),0);
}
function resourceFindings(blueprint,runs){
  const failures=runs.filter(r=>r.policy==='SKILL'&&r.terminal.result?.won===false);
  if(!failures.length)return null;
  if(blueprint.family==='route-choice'){
    const before=blueprint.rules.startEnergy;
    const cases=failures.filter(r=>r.trace.some((step,i)=>{
      const seen=i===0?r.initial:r.trace[i-1].visible;
      return seen.offer?.blocked===true&&seen.resource<seen.offer.detourCost&&step.action==='direct'&&step.visible.progress===seen.progress;
    })).map(r=>r.id);
    if(cases.length&&before+2<=Math.min(16,blueprint.rules.maxEnergy))return {rule:'ROUTE_INITIAL_ENERGY_BUDGET',field:'startEnergy',before,after:before+2,trigger:'SKILL_NOT_COMPLETED',cases};
  }
  if(blueprint.family==='crate-push'){
    const before=blueprint.rules.moveLimit;
    const cases=failures.filter(r=>{
      const n=r.trace.length;
      if(r.terminal.turn!==before||n<4)return false;
      const early=r.trace[n-4].visible,late=r.trace[n-2].visible;
      return early.offer!==null&&late.offer!==null&&distance(late.offer)<distance(early.offer);
    }).map(r=>r.id);
    if(cases.length&&before+2<=60)return {rule:'CRATE_FINAL_MOVE_BUDGET',field:'moveLimit',before,after:before+2,trigger:'SKILL_NOT_COMPLETED',cases};
  }
  return null;
}
function countFacts(rows,policy){return rows.filter(x=>x.policy===policy);}
const sum=(rows,slot)=>rows.reduce((n,r)=>n+r[slot].netProgress,0);
const ratio=(rows,slot)=>sum(countFacts(rows,'SKILL'),slot)/Math.max(3,sum(countFacts(rows,'RANDOM'),slot));
function verifyOneTransform(candidate,plan,observed){
  // Exactly one candidate on exactly the enrolled matrix. No alternate seed,
  // alternative ruleset, reward knob, test reroll or candidate search.
  const checks=plan.cases.map((once,i)=>({id:once.id,seed:once.seed,policy:once.policy,
    before:sourceFacts(observed[i]),after:sourceFacts(expectedReplay(candidate,once))}));
  const nonRegression=checks.every(c=>c.policy==='IDLE'?same(c.before,c.after):
    (!c.before.won||c.after.won)&&c.after.netProgress>=c.before.netProgress&&
    (c.before.firstProgressTurn===null||c.after.firstProgressTurn!==null&&c.after.firstProgressTurn<=c.before.firstProgressTurn));
  const newSkillWins=countFacts(checks,'SKILL').filter(c=>!c.before.won&&c.after.won).map(c=>c.id);
  const priorRatio=ratio(checks,'before'),candidateRatio=ratio(checks,'after');
  return {scope:REPAIR_SCOPE,runMatrixCount:1,checks,newSkillWins,nonRegression,priorRatio,candidateRatio,
    acceptable:nonRegression&&newSkillWins.length>0&&!(priorRatio>=1.6&&candidateRatio<1.6),
    independentBrowserRetestRequired:true};
}

function derive(capture){
  const {blueprint,plan,recomputed,verified}=capture;
  const capturedCodes=recomputed.failureCodes;
  const change=capturedCodes.includes('SKILL_NOT_COMPLETED')&&!capturedCodes.some(x=>hardStops.has(x))?
    resourceFindings(blueprint,verified.manifest.runs):null;
  if(!change)return {status:'MANUAL_REVIEW_REQUIRED',change:null,blueprint:null,newSourceDigest:null,preflight:null,
    next:'MANUAL_REPAIR_REQUIRED',unresolvedUntilNewCapture:capturedCodes};
  const candidate=validateBlueprint({...blueprint,rules:{...blueprint.rules,[change.field]:change.after}});
  const preflight=verifyOneTransform(candidate,plan,verified.manifest.runs);
  if(!preflight.acceptable)return {status:'NO_IMPROVEMENT',change,blueprint:null,newSourceDigest:null,preflight,
    next:'NO_AUTOMATIC_ALTERNATE_ATTEMPT',unresolvedUntilNewCapture:capturedCodes};
  return {status:'READY_FOR_NEW_REVIEW',change,blueprint:candidate,newSourceDigest:digest(candidate),preflight,
    next:'REVIEWER_REWORK_DECISION_THEN_FRESH_VERSION',unresolvedUntilNewCapture:capturedCodes};
}

function persist(ctx,p,capture){
  const {plan,verified}=capture;
  const rows=sql(ctx,'SELECT * FROM gf_repair_proposals WHERE tenant_id=? AND project_id=? AND owner_epoch=? ORDER BY attempt').all(p.tenantId,p.id,p.ownerEpoch);
  const existing=rows.find(row=>row.old_version_id===p.versionId);
  if(existing){
    if(existing.capture_id!==plan.runId||existing.capture_sha!==verified.receiptSha256)fail(ctx,'REPAIR_ALREADY_EVALUATED','Only one bound transform per failed version');
    return decoded(ctx,existing);
  }
  if(rows.length>=MAX_REPAIR_ATTEMPTS)fail(ctx,'REPAIR_LIMIT','Automatic repair attempt budget is exhausted');
  const oldSeeds=rows.length?decoded(ctx,rows[0]).seeds:null;
  if(oldSeeds&&!same(oldSeeds,plan.seeds))fail(ctx,'REPAIR_SEEDS_CHANGED','Cannot reroll the original experiment seeds');
  const preview=derive(capture);
  const value={id:randomUUID(),ruleset:REPAIR_RULESET_ID,scope:REPAIR_SCOPE,binding:plan.binding,seeds:plan.seeds,
    capture:{runId:plan.runId,receiptSha256:verified.receiptSha256,evidenceSha256:verified.evidenceSha256,planSha256:digest(plan),sourceDigest:plan.sourceDigest,audioRequired:plan.audioRequired===true},
    attempt:rows.length+1,maxAttempts:MAX_REPAIR_ATTEMPTS,createdAt:ctx.now,...preview};
  sql(ctx,'INSERT INTO gf_repair_proposals VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(value.id,p.tenantId,p.id,p.ownerEpoch,p.versionId,plan.runId,verified.receiptSha256,value.attempt,canonical(value),digest(value),ctx.actor.userId,ctx.now);
  return value;
}

function productionVersion(ctx,p){
  const v=sql(ctx,'SELECT parent_id,payload,tenant_id,project_id,completed_reworks FROM gf_prod_versions WHERE id=?').get(p.versionId);
  if(!v||v.project_id!==p.id||v.tenant_id!==p.tenantId)fail(ctx,'REPAIR_VERSION_UNVERIFIED','Current production lineage could not be verified');
  return {...v,fields:readJson(ctx,v.payload)};
}
function hasIndependentAuthorization(v,proposal){
  const qa=v.fields.quality?.autoQa;
  return v.completed_reworks<MAX_REPAIR_ATTEMPTS&&v.fields.quality?.verdict==='REWORK'&&qa?.status==='REWORK_RECOMMENDED'&&
    qa.runId===proposal.capture.runId&&qa.evidenceSha256===proposal.capture.evidenceSha256&&qa.receiptSha256===proposal.capture.receiptSha256;
}

/** Coordinator must validate immediately before opening a version in the same transaction. */
export function validateRepairProposal(ctx,b){
  actor(ctx,proposalRoles);
  const p=project(ctx,b,true),proposal=decoded(ctx,ownedProposal(ctx,p,b.proposalId));
  if(p.state!=='REWORK_REQUIRED'||p.qualityStatus!=='REWORK'||proposal.status!=='READY_FOR_NEW_REVIEW'||!sameBinding(proposal.binding,{tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId:p.rulesetId})||linkOf(ctx,proposal.id))
    fail(ctx,'REPAIR_NOT_AUTHORIZED','A current independent rework decision for this failure is required');
  const v=productionVersion(ctx,p);
  if(!hasIndependentAuthorization(v,proposal)||v.fields.quality?.id!==p.qualityId)
    fail(ctx,'REPAIR_NOT_AUTHORIZED','Independent production rework has not bound this signed capture, or its budget is spent');
  const checked=currentCapture(ctx,p,proposal.capture.runId);
  if(!same(checked.plan.seeds,proposal.seeds)||checked.plan.sourceDigest!==proposal.capture.sourceDigest||digest(validateBlueprint(proposal.blueprint))!==proposal.newSourceDigest)
    fail(ctx,'REPAIR_EVIDENCE_UNVERIFIED','Proposal is no longer bound to the exact verified repair inputs');
  return proposal;
}

/** Attach lineage only after production independently registers the exact newly signed blueprint. */
export function linkRepairVersion(ctx,b){
  actor(ctx,proposalRoles);
  const p=project(ctx,b),proposal=decoded(ctx,ownedProposal(ctx,p,b.proposalId));
  const v=productionVersion(ctx,p),compiled=v.fields.blueprint;
  if(p.versionId!==b.versionId||p.state!=='GRAYBOX_PENDING'||p.buildSha256!=null||proposal.status!=='READY_FOR_NEW_REVIEW'||v.parent_id!==proposal.binding.versionId||v.fields.reworkCause!=='QUALITY' ||
      !compiled||!isId(compiled.artifactId)||!isHash(compiled.buildSha256)||compiled.buildSha256===proposal.binding.buildSha256||compiled.sourceDigest!==proposal.newSourceDigest||compiled.rulesetId!==proposal.binding.rulesetId||
      (b.artifactId!==undefined&&b.artifactId!==compiled.artifactId))
    fail(ctx,'REPAIR_VERSION_UNVERIFIED','Expected a fresh review version with the exact registered repair blueprint');
  const predecessor=productionVersion(ctx,{...p,versionId:v.parent_id});
  if(!hasIndependentAuthorization(predecessor,proposal))fail(ctx,'REPAIR_NOT_AUTHORIZED','Prior version lacks independent authorization for this exact repair');
  const prior=linkOf(ctx,proposal.id);
  if(prior){
    if(prior.versionId!==p.versionId||prior.artifactId!==compiled.artifactId)fail(ctx,'REPAIR_ALREADY_LINKED','Repair can only create one successor');
    return prior;
  }
  sql(ctx,'INSERT INTO gf_repair_links VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(proposal.id,p.tenantId,p.id,p.ownerEpoch,p.versionId,compiled.artifactId,compiled.buildSha256,compiled.sourceDigest,canonical(proposal.seeds),ctx.actor.userId,ctx.now);
  return linkOf(ctx,proposal.id);
}

/** A review and capture lock must use these original parameters, not a caller's reseeded matrix. */
export function lookupRepairSeeds(db,{tenantId,ownerEpoch,projectId,versionId}){
  const row=db.prepare('SELECT seed_manifest FROM gf_repair_links WHERE tenant_id=? AND project_id=? AND owner_epoch=? AND version_id=?').get(tenantId,projectId,ownerEpoch,versionId);
  return row?JSON.parse(row.seed_manifest):null;
}

export function handle(ctx,action,b={}){
  actor(ctx,action==='repair.propose'?proposalRoles:readRoles);
  const p=project(ctx,b,action==='repair.propose');
  if(action==='repair.get'){
    const value=decoded(ctx,ownedProposal(ctx,p,b.proposalId));return {proposal:value,lineage:linkOf(ctx,value.id)};
  }
  if(action==='repair.list'){
    const rows=sql(ctx,'SELECT * FROM gf_repair_proposals WHERE tenant_id=? AND project_id=? AND owner_epoch=? ORDER BY attempt').all(p.tenantId,p.id,p.ownerEpoch);
    return {proposals:rows.map(row=>({proposal:decoded(ctx,row),lineage:linkOf(ctx,row.id)}))};
  }
  if(action==='repair.propose'){
    if(!states.has(p.state))fail(ctx,'REPAIR_NOT_AUTHORIZED','Current version is not waiting on independent quality review or approved rework');
    if(productionVersion(ctx,p).completed_reworks>=MAX_REPAIR_ATTEMPTS)fail(ctx,'REPAIR_LIMIT','Production rework budget is exhausted');
    const value=persist(ctx,p,currentCapture(ctx,p,b.runId));return {proposal:value};
  }
  fail(ctx,'NOT_FOUND','Unknown repair operation',404);
}
