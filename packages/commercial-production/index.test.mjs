import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {demoCandidates} from "../greenlight/index.mjs";
import {handle,install,lookupProject,ProductionError,QUALITY_GATES,qualityGatesFor,transferProject} from "./index.mjs";

const sha = label => createHash("sha256").update("synthetic test " + label).digest("hex");
const rulesetId = "quality-test-v1";
const sourceCommit = "1".repeat(40);
const blueprintId = "blueprint-artifact-fixture";
const sourceDigest = sha("blueprint canonical specification");
const time = 1800000000000;
const evaluate = (f, fields) => f.command("reviewer","jury","production.quality",fields);
const failing = expected => error => error instanceof ProductionError && error.code === expected;

function h(){
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  install(db);
  let latest, verified, blueprintResolver, autoQaReport, campaignReport, repairResolver, requireAutoQaEvidence=false;
  function command(role,userId,action,body={},tenantId="tenant-one",bind=true) {
    const ctx={db,actor:{tenantId,userId,role},now:time,
      fail(code,message,status){throw new ProductionError(code,message,status)},
      resolveRunnerResult(id){ return id === "job-1" ? verified : null; },
      requireAutoQaEvidence,resolveAutoQaReport(id){return autoQaReport?.runId===id?autoQaReport:null;},
      resolveCampaignReport(id){return campaignReport?.runId===id?campaignReport:null;},
      ...(blueprintResolver ? {resolveBlueprintArtifact:blueprintResolver} : {}),
      ...(repairResolver ? {resolveTrustedRepair:repairResolver} : {})};
    const inputs = latest && bind ?
      {projectId:latest.id,revision:latest.revision,versionId:latest.versionId,...body} : body;
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = handle(ctx,action,inputs);
      db.exec("COMMIT");
      if (out.project && !["production.list","production.get"].includes(action)) latest=out.project;
      return out;
    } catch(e) {db.exec("ROLLBACK");throw e;}
  }
  return {
    db,command,setVerified(v){verified=v;},latest(){return latest;},
    setBlueprintResolver(fn){blueprintResolver=fn;},
    setAutoQa(value){requireAutoQaEvidence=true;autoQaReport=value;},
    setCampaignQa(value){campaignReport=value;},
    setRepairResolver(fn){repairResolver=fn;},
    start(candidates=demoCandidates()) {
      return command("owner","first-owner","production.intake",{batchId:"batch-1",coderId:"coder",candidates});
    },
    gray(proof=proofFixture()){
      return command("reviewer","producer","production.graybox",{proof});
    },
    ledger(){
      return command("reviewer","producer","production.lock_ledger",{ledger:ledgerFixture()});
    },
    build(tag="one", overrides={}){
      verified={state:"SUCCEEDED",tenantId:latest.tenantId,projectId:latest.id,versionId:latest.versionId,
        buildSha256:sha("build "+tag),evidenceSha256:sha("job report "+tag),artifactBound:true,
        completedBy:"runner",rulesetId,sourceCommit,...overrides};
      return command("operator","builder","production.register_build",{jobId:"job-1"});
    },
    buildsThroughQuality(tag="one"){this.gray();this.ledger();return this.build(tag);},
    quality(assessment=scored()){
      return evaluate({command}, {assessment,buildSha256:latest.buildSha256,rulesetId});
    },
    decide(decision, extra={}){
      const {buildSha256,qualityId}=latest;
      return command("owner","first-owner","production.decide",{
        buildSha256,qualityId,rulesetId,decision,reason:"Only an automated fixture",...extra});
    }
  };
}

function proofFixture(winner="mixed") {
  const attempt=(s,choice,progress,tag)=>({choice,progress,evidenceSha256:sha(s+choice+tag)});
  return {
    artifactSha256:sha("test graybox bytes"),
    reference:"test-only:graybox",options:["direct","bank"],
    scenarios:[
      {id:"A",seed:1,initialSha256:sha("initA"),controlsSha256:sha("budgetA"),expected:"direct",
        fixed:[attempt("A","direct",5,"fixed"),attempt("A","bank",1,"fixed")],
        adaptive:attempt("A","direct",5,"adaptive")},
      {id:"B",seed:2,initialSha256:sha("initB"),controlsSha256:sha("budgetB"),expected:"bank",
        fixed:[attempt("B","direct",1,"fixed"),attempt("B","bank",5,"fixed")],
        adaptive:winner==="mixed"?attempt("B","bank",5,"adaptive"):attempt("B","direct",1,"adaptive")},
    ],
  };
}
function ledgerFixture(){
  return {rulesetId,sourceCommit,objective:"Energy reaches checkpoint",unit:"one delivered unit",
    coreLoop:"Choose a route from equally available fixed actions",reference:"test-only:locked-ledger",
    artifactSha256:sha("test-ledger"),mode:"ORIGINAL",
    seeds:[{seed:1,scenario:"A",initialSha256:sha("initA")},{seed:2,scenario:"B",initialSha256:sha("initB")},
      {seed:3,scenario:"B",initialSha256:sha("initB3")}]};
}
function scored(over={}) {
  return {kind:"SCORED",evidenceSha256:sha("test quality A"),reference:"test-only:final-evidence",
    reason:"Synthetic reviewer fixture, not a live Result",
    scores:{depth:24,juice:21,flow:17,visual:23},
    gates:Object.fromEntries(QUALITY_GATES.map(key=>[key,{pass:true,evidenceSha256:sha("gate "+key)}])),
    metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[2,3,4],randomNetProgress:[1,1,1]},
    ...over};
}
function infra(tag) {
  return {kind:"INFRA_FAILURE",evidenceSha256:sha("test infra "+tag),reference:"test-only:collector",
    reason:"Fixture simulated collector dropout; no quality score"};
}
function failure(tag) {
  return {kind:"DECISIVE_FAILURE",evidenceSha256:sha("test decisive "+tag),
    reason:"Fixture failed to start with reference handshake valid",
    reference:"test-only:failure",failedGate:"build_stability",
    failureEvidenceSha256:sha("game crash test "+tag)};
}
function safeBlueprint(f, overrides={}) {
  const p=f.latest();
  return {artifactId:blueprintId,candidateId:p.candidateId,ownerEpoch:p.ownerEpoch,
    tenantId:p.tenantId,versionId:p.versionId,projectId:p.id,artifactBound:true,
    state:"SUCCEEDED",kind:"SAFE_BLUEPRINT_COMPILE",rulesetId,sourceDigest,
    buildSha256:sha("compiled actual artifact"),evidenceSha256:sha("compile evidence manifest"),
    compilerId:"safe-compiler-v1",signatureKeyId:"test-key-not-prod",
    automatedChecks:{schemaValidated:true,artifactSignatureVerified:true,deterministicReplay:true},...overrides};
}
function noteBlueprint(f,b={}) {
  return f.command("operator","builder","production.register_blueprint",{artifactId:blueprintId,...b});
}
function finishBlueprint(f,b={}) {
  return f.command("operator","builder","production.register_build",{artifactId:blueprintId,...b});
}
function digestLedger(extra={}) {
  return {...ledgerFixture(),sourceCommit:undefined,sourceDigest,...extra};
}
function lockBlueprintLedger(f,extra={}) {
  return f.command("reviewer","producer","production.lock_ledger",{ledger:digestLedger(extra)});
}

test("commercial production retains scoped immutable intake through exact human approval",()=>{
  const f=h();
  const result=f.start();
  assert.equal(result.batch.selectedId,"candidate-b");
  assert.equal(result.project.candidateId,"candidate-b");
  assert.equal(result.project.state,"GRAYBOX_PENDING");
  assert.equal(result.project.revision,1);
  f.buildsThroughQuality();
  const rated=f.quality();
  assert.equal(rated.project.qualityStatus,"PASS");
  assert.equal(rated.project.qualityTotal,85);
  assert.equal(rated.project.state,"WAITING_PLAYTEST");
  assert.throws(()=>f.decide("SELF_USE"),failing("PRODUCTION_INVALID_INPUT"));
  assert.throws(()=>f.decide("LISTING",{qualityId:"unrelated"}),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  const accepted=f.decide("LISTING");
  assert.equal(accepted.project.state,"APPROVED_LISTING");
  assert.equal(accepted.project.approvalId,accepted.version.decision.id);
  const fetched=f.command("auditor","audit","production.get");
  assert.equal(fetched.batch.candidates.length,10);
  assert.equal(fetched.events.length,6);
  assert.equal(fetched.version.build.buildSha256,accepted.project.buildSha256);
  assert.equal(fetched.version.quality.assessment.source,"REVIEWER_ATTESTED");
  assert.deepEqual(lookupProject(f.db,accepted.project.id),accepted.project);
});

test("graybox incorrect contextual choice terminates the selected candidate with no backfill",()=>{
  const f=h();f.start();
  const {project,version}=f.gray(proofFixture("failed"));
  assert.equal(project.state,"GRAYBOX_REJECTED");
  assert.equal(project.candidateId,"candidate-b");
  assert.equal(version.graybox.proof.scenarios[1].pass,false);
  assert.throws(()=>f.ledger(),failing("PRODUCTION_STATE_CONFLICT"));
  assert.throws(()=>f.start(demoCandidates()),failing("PRODUCTION_BATCH_LOCKED"));
  assert.equal(f.command("owner","first-owner","production.list").projects.length,1);
});

test("zero winners still lock the batch",()=>{
  const f=h(), candidates=demoCandidates(); candidates[1].checks.ip="pending";
  const r=f.start(candidates);
  assert.equal(r.batch.status,"NO_WINNER");
  assert.equal(r.project,null);
  assert.equal(f.command("owner","first-owner","production.list").batches[0].status,"NO_WINNER");
  assert.throws(()=>f.db.exec("DELETE FROM gf_prod_batches"),/immutable/);
  assert.throws(()=>f.start(),failing("PRODUCTION_BATCH_LOCKED"));
});

test("tenant, role, revision and distinct reviewer identities enforce before commit",()=>{
  const f=h(); const first=f.start().project;
  assert.throws(()=>f.command("owner","foreign","production.get",{},"tenant-two"),failing("PRODUCTION_NOT_FOUND"));
  assert.equal(f.command("owner","foreign","production.list",{},"tenant-two").projects.length,0);
  assert.throws(()=>f.command("worker","worker","production.graybox",{proof:proofFixture()}),failing("PRODUCTION_ROLE_REQUIRED"));
  assert.throws(()=>f.command("reviewer","coder","production.graybox",{proof:proofFixture()}),failing("PRODUCTION_INDEPENDENCE_REQUIRED"));
  f.gray();
  assert.throws(()=>f.command("reviewer","producer","production.lock_ledger",{revision:first.revision,ledger:ledgerFixture()}),
    failing("PRODUCTION_REVISION_CONFLICT"));
  f.ledger();f.build();
  assert.throws(()=>f.command("reviewer","producer","production.quality",{
    rulesetId,buildSha256:f.latest().buildSha256,assessment:scored()}),failing("PRODUCTION_INDEPENDENCE_REQUIRED"));
  assert.equal(f.latest().state,"QUALITY_PENDING");
});

test("build registration rejects self-reported body and misbound trusted results",()=>{
  const f=h();f.start();f.gray();f.ledger();
  assert.throws(()=>f.command("owner","first-owner","production.register_build",
    {jobId:"missing",buildSha256:sha("counterfeit")}),failing("PRODUCTION_BUILD_UNVERIFIED"));
  for (const wrong of [{tenantId:"tenant-two"},{versionId:"another-version"},{projectId:"other-project"},
    {rulesetId:"other-rule"},{evidenceSha256:"no digest"},{state:"RUNNING"},{artifactBound:false}]) {
    assert.throws(()=>f.build("one",wrong),failing("PRODUCTION_BUILD_UNVERIFIED"));
  }
  assert.throws(()=>f.build("one",{sourceCommit:"2".repeat(40)}),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  f.build();
  assert.equal(f.latest().state,"QUALITY_PENDING");
});

test("high score cannot offset a category failure; 82 qualifies for playtest, not listing",()=>{
  const f=h();f.start();f.buildsThroughQuality();
  const r=f.quality(scored({scores:{depth:19,juice:25,flow:20,visual:25}}));
  assert.equal(r.project.qualityTotal,89);
  assert.equal(r.project.qualityStatus,"REWORK");
  assert.ok(r.version.quality.assessment.failures.includes("score_depth"));

  const g=h();g.start();g.buildsThroughQuality();
  const pass=g.quality(scored({scores:{depth:23,juice:21,flow:17,visual:21}}));
  assert.equal(pass.project.qualityTotal,82);
  assert.equal(pass.project.qualityStatus,"PASS");
  assert.throws(()=>g.decide("LISTING"),failing("PRODUCTION_LISTING_QUALITY"));
  assert.equal(g.decide("SELF_USE",{subjectId:"tenant-owner"}).project.state,"APPROVED_SELF");
});

test("terminal quality kill counts only completed independent builds, not requeue or infra",()=>{
  const f=h();f.start();f.buildsThroughQuality();
  assert.equal(f.quality(infra(1)).version.completedReworks,0);
  assert.equal(f.quality(failure(1)).project.state,"REWORK_REQUIRED");
  const firstKey=f.latest().versionId;
  f.command("operator","operator","production.start_rework",{changeNote:"First fixture change"});
  assert.equal(f.command("owner","first-owner","production.get").version.completedReworks,0);
  f.gray();f.ledger();
  assert.throws(()=>f.build("one"),failing("PRODUCTION_BUILD_UNCHANGED"));
  assert.equal(f.build("two").version.completedReworks,1);
  f.quality(failure(2));
  f.command("owner","first-owner","production.start_rework",{changeNote:"Second fixture change"});
  const second=f.buildsThroughQuality("three");
  assert.equal(second.version.completedReworks,2);
  const final=f.quality(failure(3));
  assert.equal(final.project.qualityStatus,"KILL_QUALITY");
  assert.equal(final.project.state,"KILLED_QUALITY");
  assert.equal(final.project.qualityTotal,null);
  const history=f.command("auditor","audit","production.get").versions;
  assert.equal(history[0].id,firstKey);
  assert.deepEqual(history.map(v=>v.quality.verdict),["REWORK","REWORK","KILL_QUALITY"]);
  assert.deepEqual(history.map(v=>v.completedReworks),[0,1,2]);
  assert.throws(()=>f.db.prepare("UPDATE gf_prod_versions SET payload='{}' WHERE id=?").run(firstKey),/frozen/);
  assert.throws(()=>f.db.exec("DELETE FROM gf_prod_evidence"),/append-only/);
});

test("skill ratio averages signed progress first and uses a denominator floor of one",()=>{
  const f=h();f.start();f.buildsThroughQuality();
  const weak=f.quality(scored({metrics:{
    idleWins:0,firstRewardSeconds:10,skillNetProgress:[1,1,1],randomNetProgress:[-1,0,1],
  }}));
  assert.equal(weak.version.quality.assessment.metrics.skillRatio,1);
  assert.ok(weak.version.quality.assessment.failures.includes("skill_ratio"));
  assert.equal(weak.project.qualityStatus,"REWORK");
});

test("repeated or malformed infrastructure evidence neither creates a duplicate nor a low score",()=>{
  const f=h();f.start();f.buildsThroughQuality();
  assert.throws(()=>f.quality({...infra(1),failedGate:"build_stability"}),failing("PRODUCTION_INVALID_EVIDENCE"));
  f.quality(infra(1));
  assert.throws(()=>f.quality(infra(1)),failing("PRODUCTION_DUPLICATE_EVIDENCE"));
  f.quality(infra(2));
  const last=f.quality(infra(3));
  assert.equal(last.project.state,"NEEDS_ATTENTION");
  assert.equal(last.project.qualityStatus,"RETRY_INFRA");
  assert.equal(last.project.qualityTotal,null);
  assert.equal(last.version.completedReworks,0);
});

test("verified marketplace transfer CAS revokes prior tenant visibility and withholds its internal evidence",()=>{
  const f=h();f.start();f.buildsThroughQuality();f.quality();f.decide("LISTING");
  const p=f.latest();
  const args={projectId:p.id,fromTenantId:p.tenantId,toTenantId:"tenant-two",expectedOwnerEpoch:1,
    expectedRevision:p.revision,versionId:p.versionId,buildSha256:p.buildSha256,orderId:"order-001",now:time+1};
  assert.throws(()=>transferProject(f.db,{...args,expectedRevision:p.revision-1}),failing("PRODUCTION_TRANSFER_CONFLICT"));
  const moved=transferProject(f.db,args);
  assert.equal(moved.ownerEpoch,2);
  assert.equal(moved.tenantId,"tenant-two");
  assert.equal(moved.state,"TRANSFERRED");
  assert.equal(moved.coderId,null);
  assert.throws(()=>f.command("owner","first-owner","production.get"),failing("PRODUCTION_NOT_FOUND"));
  const buyer=f.command("owner","new-owner","production.get",{},"tenant-two");
  assert.equal(buyer.version.ledger,undefined);
  assert.equal(buyer.batch,null);
  assert.equal(buyer.versions.length,0);
  assert.deepEqual(buyer.events.map(x=>x.type),["production.transferred"]);
});

test("trusted blueprint remains pending until independently reviewed, then registers the same immutable build",()=>{
  const f=h();f.start();let compiled=safeBlueprint(f);const calls=[];
  f.setBlueprintResolver(req=>{calls.push(req);return req.artifactId===blueprintId?compiled:null;});
  const initial=noteBlueprint(f);
  assert.equal(initial.project.state,"GRAYBOX_PENDING");
  assert.equal(initial.version.blueprint.automatedEvidenceId,null);
  assert.equal(initial.version.blueprint.verificationScope,"COMPILER_AND_ARTIFACT_ONLY");
  assert.equal(initial.project.qualityStatus,null);
  assert.throws(()=>noteBlueprint(f),failing("PRODUCTION_BLUEPRINT_LOCKED"));
  assert.throws(()=>f.command("reviewer","producer","production.graybox",
    {automatedEvidenceId:initial.version.blueprint.id}),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  assert.throws(()=>f.gray(),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  assert.equal(f.gray({...proofFixture(),artifactSha256:compiled.buildSha256})
    .version.graybox.proof.kind,"REVIEWER_ATTESTED");
  assert.throws(()=>f.ledger(),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  assert.throws(()=>lockBlueprintLedger(f,{sourceCommit}),failing("PRODUCTION_INVALID_EVIDENCE"));
  assert.throws(()=>lockBlueprintLedger(f,{sourceDigest:sha("mismatched blueprint")}),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  const locked=lockBlueprintLedger(f);
  assert.equal(locked.project.qualityScope,"INTERNAL_H5");
  assert.equal(locked.version.ledger.sourceCommit,null);
  compiled={...compiled,evidenceSha256:sha("different evidence")};
  assert.throws(()=>finishBlueprint(f),failing("PRODUCTION_EVIDENCE_MISMATCH"));
  compiled=safeBlueprint(f);
  const result=finishBlueprint(f);
  assert.equal(result.project.state,"QUALITY_PENDING");
  assert.equal(result.version.build.sourceDigest,sourceDigest);
  assert.equal(result.version.build.sourceCommit,null);
  assert.equal(result.version.build.compilerEvidenceId,initial.version.blueprint.id);
  assert.deepEqual(new Set(calls.map(x=>x.purpose)),new Set(["GRAYBOX","BUILD"]));
  assert.ok(calls.every(x=>x.ownerEpoch===1&&x.projectId===result.project.id&&x.candidateId==="candidate-b"));
  assert.throws(()=>f.quality(),failing("PRODUCTION_INVALID_EVIDENCE"));
  const gates=Object.fromEntries(qualityGatesFor(locked.version.ledger).map(key=>
    [key,{pass:true,evidenceSha256:sha("test reviewer gate "+key)}]));
  const passed=f.quality(scored({gates}));
  assert.equal(passed.project.qualityStatus,"PASS");
  assert.equal(passed.version.quality.assessment.source,"REVIEWER_ATTESTED");
  assert.equal(passed.version.quality.assessment.externalReleaseStatus,"UNVERIFIED");
  assert.equal(passed.version.quality.compilerEvidenceId,initial.version.blueprint.id);
  assert.throws(()=>f.decide("LISTING"),failing("PRODUCTION_LISTING_SCOPE"));
  assert.equal(f.decide("SELF_USE",{subjectId:"studio"}).project.state,"APPROVED_SELF");
});

test("uncorroborated and mis-scoped blueprint results do not change production",()=>{
  const f=h();f.start();
  assert.throws(()=>noteBlueprint(f,{buildSha256:sha("client self-report")}),failing("PRODUCTION_BLUEPRINT_UNVERIFIED"));
  for (const override of [{ownerEpoch:2},{candidateId:"candidate-c"},{tenantId:"tenant-two"},{versionId:"older"},
    {artifactId:"anotherArtifact"},{kind:"GRAYBOX_PROBE"},{signatureKeyId:null},{sourceCommit},
    {automatedChecks:{schemaValidated:true,deterministicReplay:true,artifactSignatureVerified:false}}]) {
    f.setBlueprintResolver(()=>safeBlueprint(f,override));
    assert.throws(()=>noteBlueprint(f),failing("PRODUCTION_BLUEPRINT_UNVERIFIED"));
  }
  assert.equal(f.command("auditor","audit","production.get").project.revision,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM gf_prod_evidence").get().n,0);
});

test("separately verified automated graybox evidence records facts but does not sign a verdict",()=>{
  const f=h();f.start();
  let compiled=safeBlueprint(f);
  compiled={...compiled,proof:{...proofFixture(),artifactSha256:compiled.buildSha256}};
  f.setBlueprintResolver(()=>compiled);
  assert.throws(()=>noteBlueprint(f),failing("PRODUCTION_BLUEPRINT_UNVERIFIED"));
  assert.equal(f.db.prepare("SELECT count(*) n FROM gf_prod_evidence").get().n,0);
  compiled.proofEvidenceSha256=sha("trusted separate automated probe evidence");
  const registered=noteBlueprint(f);
  assert.equal(registered.project.state,"GRAYBOX_PENDING");
  assert.equal(registered.version.graybox,null);
  assert.ok(registered.version.blueprint.automatedEvidenceId);
  const accepted=f.command("reviewer","producer","production.graybox",
    {automatedEvidenceId:registered.version.blueprint.automatedEvidenceId});
  assert.equal(accepted.project.state,"LEDGER_PENDING");
  assert.equal(accepted.version.graybox.by,"producer");
  assert.equal(accepted.version.graybox.proof.kind,"AUTOMATED_COMPARISON");
});

test("reviewed evidence cannot replace a recorded failing automated comparison with a pass claim",()=>{
  const f=h();f.start();
  let compiled=safeBlueprint(f);
  compiled={...compiled,proof:{...proofFixture("failed"),artifactSha256:compiled.buildSha256},
    proofEvidenceSha256:sha("failing immutable browser comparison")};
  f.setBlueprintResolver(()=>compiled);
  const registered=noteBlueprint(f);
  assert.throws(()=>f.gray({...proofFixture(),artifactSha256:compiled.buildSha256}),
    failing("PRODUCTION_EVIDENCE_MISMATCH"));
  const reviewed=f.command("reviewer","producer","production.graybox",
    {automatedEvidenceId:registered.version.blueprint.automatedEvidenceId});
  assert.equal(reviewed.project.state,"GRAYBOX_REJECTED");
});

test("technical capture requires independent review and cannot roll its verified failure into a pass",()=>{
  const f=h();f.start();
  const compiled=safeBlueprint(f);
  f.setBlueprintResolver(()=>compiled);
  noteBlueprint(f);f.gray({...proofFixture(),artifactSha256:compiled.buildSha256});
  const ledger=lockBlueprintLedger(f).version.ledger;
  finishBlueprint(f);
  const gates=Object.fromEntries(qualityGatesFor(ledger).map(key=>
    [key,{pass:true,evidenceSha256:sha("test independent gate "+key)}]));
  const p=f.latest();
  const binding={tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,
    artifactId:blueprintId,buildSha256:p.buildSha256,rulesetId};
  const qa={status:"REWORK_RECOMMENDED",scope:"CHROMIUM_SYNTHETIC_PLAY",
    adjudication:"INDEPENDENT_REVIEW_REQUIRED",runId:"browser-run",sourceDigest,binding,
    evidenceSha256:sha("test signed browser manifest"),receiptSha256:sha("test signed browser capture"),
    failureCodes:["REPLAY_MISMATCH"],metrics:{
      idleWins:0,firstRewardMs:[58,85,90],skillNetProgress:[5,5,5],randomNetProgress:[1,1,1],
    }};
  f.setAutoQa({...qa,binding:{...binding,ownerEpoch:2}});
  assert.throws(()=>f.quality(scored({gates})),failing("PRODUCTION_AUTOQA_REQUIRED"));
  const fields={assessment:scored({gates}),rulesetId,buildSha256:p.buildSha256,autoQaRunId:qa.runId};
  assert.throws(()=>evaluate(f,fields),failing("PRODUCTION_AUTOQA_MISMATCH"));
  f.setAutoQa(qa);
  const reviewed=evaluate(f,fields);
  assert.equal(reviewed.project.state,"REWORK_REQUIRED");
  assert.deepEqual(reviewed.version.quality.assessment.metrics.skillNetProgress,[5,5,5]);
  assert.equal(reviewed.version.quality.assessment.metrics.firstRewardSeconds,0.09);
  assert.ok(reviewed.version.quality.assessment.failures.includes("browser_replay_mismatch"));
  assert.equal(reviewed.version.quality.autoQa.runId,qa.runId);

  const proposal={repairProposalId:"repair-bound-to-browser-run",changeNote:"Only a server-approved, reproducible change"};
  const apply=()=>f.command("owner","first-owner","production.start_rework",proposal);
  const repairedSource=sha("new repair specification");
  assert.throws(apply,failing("PRODUCTION_REPAIR_UNVERIFIED"));
  f.setRepairResolver(ref=>({...ref,ownerEpoch:ref.ownerEpoch+1,proposedSourceDigest:repairedSource}));
  assert.throws(apply,failing("PRODUCTION_REPAIR_UNVERIFIED"));
  f.setRepairResolver(ref=>({...ref,proposedSourceDigest:repairedSource}));
  const repair=apply();
  assert.equal(repair.project.state,"GRAYBOX_PENDING");
  assert.equal(repair.project.repairProposalId,proposal.repairProposalId);
  assert.notEqual(repair.project.versionId,reviewed.project.versionId);
  assert.equal(repair.project.buildSha256,null);
  f.setBlueprintResolver(()=>safeBlueprint(f));
  assert.throws(()=>noteBlueprint(f),failing("PRODUCTION_REPAIR_SOURCE_MISMATCH"));
  const fresh=safeBlueprint(f,{sourceDigest:repairedSource,buildSha256:sha("real new repair build")});
  f.setBlueprintResolver(()=>fresh);
  noteBlueprint(f);f.gray({...proofFixture(),artifactSha256:fresh.buildSha256});
  const seeds=ledger.seeds.map((s,i)=>({...s,initialSha256:sha("fresh opening "+i)}));
  assert.throws(()=>lockBlueprintLedger(f,{sourceDigest:repairedSource,seeds:[...seeds.slice(0,2),{...seeds[2],seed:50}]}),
    failing("PRODUCTION_REPAIR_SEEDS_CHANGED"));
  assert.throws(()=>lockBlueprintLedger(f,{sourceDigest:repairedSource,seeds:[seeds[0],{...seeds[1],scenario:"A"},seeds[2]]}),
    failing("PRODUCTION_REPAIR_SEEDS_CHANGED"));
  const locked=lockBlueprintLedger(f,{sourceDigest:repairedSource,seeds});
  assert.deepEqual(locked.version.ledger.seeds,seeds);
});

test('a three-level signed campaign cannot use single-level, incomplete or foreign QA, and does not self-approve',()=>{
  const f=h();f.start();
  const campaign={schemaVersion:1,adMode:'none',sha256:sourceDigest,levels:['first','middle','final'].map(id=>({id,blueprintSha256:sha(id)}))};
  f.setBlueprintResolver(()=>safeBlueprint(f,{campaign:{...campaign,levels:campaign.levels.slice(0,2)}}));
  assert.throws(()=>noteBlueprint(f),failing('PRODUCTION_BLUEPRINT_UNVERIFIED'));
  const compiled=safeBlueprint(f,{campaign});
  f.setBlueprintResolver(()=>compiled);
  noteBlueprint(f);f.gray({...proofFixture(),artifactSha256:compiled.buildSha256});
  const ledger=lockBlueprintLedger(f).version.ledger;
  f.setBlueprintResolver(()=>({...compiled,campaign:undefined}));
  assert.throws(()=>finishBlueprint(f),failing('PRODUCTION_EVIDENCE_MISMATCH'));
  f.setBlueprintResolver(()=>compiled);finishBlueprint(f);
  const p=f.latest();
  assert.equal(p.campaignSha256,sourceDigest);assert.deepEqual(p.campaign,campaign);
  const gates=Object.fromEntries(qualityGatesFor(ledger).map(key=>[key,{pass:true,evidenceSha256:sha(key)}]));
  const fields={assessment:scored({gates}),rulesetId,buildSha256:p.buildSha256};
  const report={runId:'verified-campaign',scope:'CHROMIUM_SYNTHETIC_CAMPAIGN',status:'PASS_FOR_REVIEW',
    adjudication:'INDEPENDENT_REVIEW_REQUIRED',sourceDigest,evidenceSha256:sha('campaign evidence digest'),
    receiptSha256:sha('campaign receipt digest'),failureCodes:[],
    binding:{tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,
      artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId},
    metrics:{idleWins:0,firstRewardMs:[90,100,110],skillNetProgress:[6,7,8],randomNetProgress:[2,3,2]},
    levelEvidenceSha256:campaign.levels.map(x=>sha('evidence for '+x.id))};
  assert.throws(()=>evaluate(f,{...fields,autoQaRunId:'legacy'}),failing('PRODUCTION_CAMPAIGN_QA_REQUIRED'));
  assert.throws(()=>evaluate(f,fields),failing('PRODUCTION_CAMPAIGN_QA_REQUIRED'));
  const review={...fields,campaignRunId:report.runId};
  f.setCampaignQa({...report,binding:{...report.binding,artifactId:'old-package'}});
  assert.throws(()=>evaluate(f,review),failing('PRODUCTION_CAMPAIGN_QA_MISMATCH'));
  f.setCampaignQa({...report,levelEvidenceSha256:[report.levelEvidenceSha256[0],report.levelEvidenceSha256[0],report.levelEvidenceSha256[2]]});
  assert.throws(()=>evaluate(f,review),failing('PRODUCTION_CAMPAIGN_QA_INCOMPLETE'));
  f.setCampaignQa(report);
  assert.throws(()=>evaluate(f,review),failing('PRODUCTION_CAMPAIGN_AUDIO_REQUIRED'));
  report.audio={status:'PASS',scope:'RENDERED_DIGITAL_LOOPBACK_ONLY',location:'CAMPAIGN_LAUNCH_LEVEL',levelId:campaign.levels[1].id};
  report.audioHashes=['reference','reward','nonreward','idle','muted'].map(id=>({path:'audio-'+id+'.s16le',sha256:sha(id),bytes:64000}));
  assert.throws(()=>evaluate(f,review),failing('PRODUCTION_CAMPAIGN_AUDIO_REQUIRED'));
  report.audio.levelId=campaign.levels[0].id;
  assert.throws(()=>f.command('reviewer','producer','production.quality',review),failing('PRODUCTION_INDEPENDENCE_REQUIRED'));
  const out=evaluate(f,review);
  assert.equal(out.project.state,'WAITING_PLAYTEST');assert.equal(out.project.approvalId,null);
  assert.deepEqual(out.version.quality.campaignQa.levelEvidenceSha256,report.levelEvidenceSha256);
  assert.deepEqual(out.version.quality.assessment.metrics.skillNetProgress,report.metrics.skillNetProgress);
  f.decide('REWORK');
  f.command('owner','first-owner','production.start_rework',{changeNote:'Continue same campaign with three strong levels'});
  f.setBlueprintResolver(()=>safeBlueprint(f));
  assert.throws(()=>noteBlueprint(f),failing('PRODUCTION_CAMPAIGN_REQUIRED'));
});

test('a genuine campaign quality failure cannot be overwritten by a high reviewer score',()=>{
  const f=h();f.start();
  const campaign={schemaVersion:1,adMode:'none',sha256:sourceDigest,levels:['one','two','three'].map(id=>({id,blueprintSha256:sha(id)}))};
  const artifact=safeBlueprint(f,{campaign});f.setBlueprintResolver(()=>artifact);
  noteBlueprint(f);f.gray({...proofFixture(),artifactSha256:artifact.buildSha256});
  const ledger=lockBlueprintLedger(f).version.ledger;finishBlueprint(f);
  const p=f.latest(),runId='genuine-rework';
  f.setCampaignQa({runId,status:'REWORK_RECOMMENDED',scope:'CHROMIUM_SYNTHETIC_CAMPAIGN',adjudication:'INDEPENDENT_REVIEW_REQUIRED',
    binding:{tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId},
    sourceDigest,evidenceSha256:sha('campaign evidence'),receiptSha256:sha('signed fail'),failureCodes:['AUDIO_NO_REWARD'],
    metrics:{idleWins:0,firstRewardMs:[90,100,110],skillNetProgress:[6,7,8],randomNetProgress:[2,3,2]},
    levelEvidenceSha256:['one','two','three'].map(x=>sha('evidence '+x))});
  const gates=Object.fromEntries(qualityGatesFor(ledger).map(key=>[key,{pass:true,evidenceSha256:sha(key)}]));
  const out=evaluate(f,{assessment:scored({gates}),rulesetId,buildSha256:p.buildSha256,campaignRunId:runId});
  assert.equal(out.project.state,'REWORK_REQUIRED');
  assert.ok(out.version.quality.assessment.failures.includes('campaign_audio_no_reward'));
});
