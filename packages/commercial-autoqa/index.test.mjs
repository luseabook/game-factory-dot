import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {deflateSync} from "node:zlib";
import {blueprintExamples,compileBlueprint} from "../blueprint-engine/index.mjs";
import {captureRun} from "./browser.mjs";
import {install,handle,lookupReport,makePlan,createReceipt,verifyReceipt} from "./index.mjs";
import {expectedReplay,evaluateCapture,digest} from "./plan.mjs";

const current=Date.now, rulesetId="micro-games-rules-v1";
const p={id:"project",tenantId:"studio",ownerEpoch:1,versionId:"v1",artifactId:"artifact",
  buildSha256:"a".repeat(64),rulesetId,state:"QUALITY_PENDING"};
const seeds=[197,198,199], game=()=>blueprintExamples["route-choice"];
const scope={projectId:p.id,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,versionId:p.versionId,
  artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId};
const error=code=>e=>e.code===code;
const crc32=b=>{
  let n=0xffffffff;
  for(const byte of b){n^=byte;for(let i=0;i<8;i++)n=n&1?(n>>>1)^0xedb88320:n>>>1;}
  return (n^0xffffffff)>>>0;
};
const pngChunk=(name,data)=>{
  const text=Buffer.concat([Buffer.from(name),data]), header=Buffer.alloc(4), crc=Buffer.alloc(4);
  header.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(text));
  return Buffer.concat([header,text,crc]);
};
// Protocol-only fixture. Never presented as a captured image or used in the live browser smoke.
const fakePng=(()=>{
  const size=Buffer.alloc(13);size.writeUInt32BE(390);size.writeUInt32BE(844,4);size[8]=8;size[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk("IHDR",size),
    pngChunk("IDAT",deflateSync(Buffer.alloc((390*3+1)*844))),
    pngChunk("IEND",Buffer.alloc(0))]);
})();
function fixture(plan,key){
  const runs=plan.cases.map(item=>{
    const expected=expectedReplay(plan.blueprint,item);
    return {...item,initial:expected.initial,terminal:expected.terminal,
      trace:expected.trace.map((r,i)=>({...r,atMs:220+160*i})),
      idleElapsedMs:item.policy==="IDLE"?400:null,overflowPx:0,pageErrors:[]};
  });
  const frames=Object.fromEntries(plan.cases.flatMap(item=>[["start",fakePng],["end",fakePng]]
    .map(([step,bytes])=>[item.id+"-"+step+".png",bytes])));
  return createReceipt({plan,observedAt:current()+1,
    browser:{engine:"Chromium",version:"149.0.1.2",viewport:plan.viewport,touch:true,headless:true},
    runs,frames,signingKey:key});
}
function setup(){
  const db=new DatabaseSync(":memory:"),key=generateKeyPairSync("ed25519");
  db.exec("PRAGMA foreign_keys=ON");install(db);
  let project={...p};
  const call=(action,body={},actor={role:"owner",tenantId:p.tenantId,userId:"owner"})=>{
    const ctx={db,actor,now:current(),fail(code,message,status){throw Object.assign(new Error(message),{code,status});},
      resolveProject:id=>id===project.id?project:null,autoQaVerificationKey:key.publicKey,
      resolveAutoQaInput:b=>b.artifactId===p.artifactId?{blueprint:game(),seeds,sourceDigest:digest(game())}:null};
    db.exec("BEGIN IMMEDIATE");
    try{const result=handle(ctx,action,{projectId:p.id,...body});db.exec("COMMIT");return result;}
    catch(e){db.exec("ROLLBACK");throw e;}
  };
  return {db,call,key,setProject:value=>{project=value;},
    start:()=>call("autoqa.create",{versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,rulesetId}).run};
}

test("verified browser evidence is build-bound and low strategic differentiation yields actionable rework",()=>{
  const f=setup(),planned=f.start();
  assert.equal(planned.state,"NEEDS_CAPTURE");
  assert.equal(planned.plan.cases.length,9);
  const receipt=fixture(planned.plan,f.key.privateKey);
  const accepted=f.call("autoqa.submit",{runId:planned.id,receipt}).run;
  assert.equal(accepted.state,"REWORK_RECOMMENDED");
  assert.equal(accepted.report.binding.buildSha256,p.buildSha256);
  assert.equal(accepted.report.frameHashes.length,18);
  assert.equal(accepted.report.metrics.ratio,1.5);
  assert.equal(accepted.report.metrics.skillWins,3);
  assert.equal(accepted.report.adjudication,"INDEPENDENT_REVIEW_REQUIRED");
  assert.equal(accepted.report.externalReleaseStatus,"UNVERIFIED");
  assert.deepEqual(lookupReport(f.db,planned.id),accepted.report);
  const observed=f.call("autoqa.evidence",{runId:planned.id});
  assert.equal(observed.receiptSha256,accepted.report.receiptSha256);
  const task=f.call("autoqa.rework",{runId:planned.id}).rework;
  assert.equal(task.requiresNewVersion,true);
  assert.equal(task.findings[0].code,"LOW_SKILL_DELTA");
  assert.throws(()=>f.call("autoqa.retry",{runId:planned.id}),error("AUTOQA_RETRY_NOT_ALLOWED"));
  assert.throws(()=>f.start(),error("AUTOQA_ALREADY_PLANNED"));
  assert.throws(()=>f.db.exec("DELETE FROM gf_autoqa_runs"),/retained/);
});

test("mangled frame, altered manifest, untrusted capture key and wrong project do not produce evidence",()=>{
  const f=setup(),run=f.start();
  const accept=value=>f.call("autoqa.submit",{runId:run.id,receipt:value});
  const good=fixture(run.plan,f.key.privateKey);
  const path=good.manifest.files[0].path;
  const changed=Buffer.from(good.files[path],"base64");
  changed[100]^=32;
  assert.throws(()=>accept({...good,files:{...good.files,[path]:changed.toString("base64")}}),error("AUTOQA_RECEIPT_UNVERIFIED"));
  assert.throws(()=>accept({...good,manifest:{...good.manifest,runs:good.manifest.runs.toReversed()}}),error("AUTOQA_RECEIPT_UNVERIFIED"));
  assert.throws(()=>accept(fixture(run.plan,generateKeyPairSync("ed25519").privateKey)),error("AUTOQA_RECEIPT_UNVERIFIED"));
  assert.equal(lookupReport(f.db,run.id),null);
  assert.throws(()=>f.call("autoqa.get",{runId:run.id},{role:"owner",tenantId:"other",userId:"other"}),error("AUTOQA_NOT_FOUND"));
  f.setProject({...p,ownerEpoch:2});
  assert.throws(()=>f.call("autoqa.get",{runId:run.id}),error("AUTOQA_NOT_FOUND"));
});

test("same version evidence cannot be replayed after an independently opened version",()=>{
  const f=setup(),run=f.start(),receipt=fixture(run.plan,f.key.privateKey);
  f.setProject({...p,versionId:"v2",buildSha256:"b".repeat(64)});
  assert.throws(()=>f.call("autoqa.submit",{runId:run.id,receipt}),error("AUTOQA_BUILD_NOT_READY"));
});
test("audio-required plan refuses a visually valid receipt with no audio",()=>{
  const f=setup();
  const run=f.call("autoqa.create",{versionId:p.versionId,artifactId:p.artifactId,buildSha256:p.buildSha256,
    rulesetId,audioRequired:true}).run;
  assert.equal(run.plan.audioRequired,true);
  assert.throws(()=>f.call("autoqa.submit",{runId:run.id,receipt:fixture(run.plan,f.key.privateKey)}),
    error("AUTOQA_RECEIPT_UNVERIFIED"));
  assert.equal(lookupReport(f.db,run.id),null);
});

test("infrastructure retries preserve plan seeds and build and cannot downgrade quality",()=>{
  const f=setup();
  let run=f.start();
  for(let n=1;n<=3;n++) {
    const receipt=createReceipt({plan:run.plan,observedAt:current()+1,browser:null,
      failure:{code:"BROWSER_UNAVAILABLE"},signingKey:f.key.privateKey});
    run=f.call("autoqa.submit",{runId:run.id,receipt}).run;
    assert.equal(run.state,n===3?"NEEDS_ATTENTION":"RETRY_INFRA");
    assert.equal(run.report.machineScore,null);
    assert.throws(()=>f.call("autoqa.rework",{runId:run.id}),error("AUTOQA_REWORK_NOT_READY"));
    if(n<3){
      const previous=run;
      run=f.call("autoqa.retry",{runId:run.id}).run;
      assert.equal(run.parentRunId,previous.id);
      assert.deepEqual(run.plan.seeds,previous.plan.seeds);
      assert.deepEqual(run.plan.binding,previous.plan.binding);
      assert.throws(()=>f.call("autoqa.retry",{runId:previous.id}),error("AUTOQA_RETRY_NOT_ALLOWED"));
    }
  }
  assert.throws(()=>f.call("autoqa.retry",{runId:run.id}),error("AUTOQA_RETRY_NOT_ALLOWED"));
});

test("rule replay policies handle every declared blueprint family",()=>{
  for(const b of Object.values(blueprintExamples))for(const policy of ["IDLE","RANDOM","SKILL"]){
    const one=expectedReplay(b,{seed:b.seed,policy});
    assert.deepEqual(expectedReplay(b,{seed:b.seed,policy}),one,b.family+" "+policy);
    assert.equal(one.terminal.completed,policy!=="IDLE");
  }
});

test("configured Chrome replays signed real builds and captures valid frames",
  {skip:!process.env.FACTORY_BROWSER_EXECUTABLE,timeout:180000},async()=>{
  const artifactKey=generateKeyPairSync("ed25519"), captureKey=generateKeyPairSync("ed25519");
  for(const family of (process.env.FACTORY_AUTOQA_FAMILIES??"route-choice").split(",")){
    const blueprint=blueprintExamples[family];
    assert.ok(blueprint);
    const artifact=compileBlueprint(blueprint,{signingKey:artifactKey.privateKey});
    const binding={...scope,buildSha256:artifact.manifest.buildSha256,rulesetId:artifact.manifest.rulesetId};
    const plan=makePlan({binding,blueprint,seeds,runId:"real-capture-"+family,createdAt:current()});
    const receipt=await captureRun({plan,artifact,artifactVerificationKey:artifactKey.publicKey,
      captureSigningKey:captureKey.privateKey});
    const proof=verifyReceipt(receipt,{plan,verificationKey:captureKey.publicKey});
    assert.equal(proof.manifest.kind,"CHROMIUM_CAPTURE",JSON.stringify(proof.manifest.failure));
    assert.equal(proof.frameHashes.length,18);
    const score=evaluateCapture(plan,proof.manifest.runs);
    assert.ok(!score.failureCodes.includes("REPLAY_MISMATCH"),JSON.stringify(score.mismatches));
  }
});
