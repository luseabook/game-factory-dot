import assert from "node:assert/strict";
import test from "node:test";
import {generateKeyPairSync,sign} from "node:crypto";
import {blueprintExamples,compileBlueprint} from "../blueprint-engine/index.mjs";
import {captureRun} from "./browser.mjs";
import {canonical,hash,makePlan} from "./plan.mjs";
import {deriveAudioFixture} from "./audio.mjs";
import {verifyReceipt} from "./receipt.mjs";

const seeds=[197,198,199];
test("controlled audio fixtures pre-bind successful and nonrewarding actions for supported families",()=>{
  for(const bp of Object.values(blueprintExamples)){
    const fixture=deriveAudioFixture({seeds,blueprint:bp});
    assert.ok(fixture,bp.family);
    assert.ok(fixture.rewardAfter.progress>fixture.before.progress,bp.family);
    assert.ok(fixture.nonrewardAfter.progress<=fixture.before.progress,bp.family);
  }
});
function silentTestFixture(pack,signingKey){
  // Deliberately altered test-only build, not a production artifact or simulated PCM.
  // Let Chromium execute the actual app with the sound API missing in the game page.
  // The separate reference page can still make a real audible signal.
  const files={...pack.files,"game.js":Buffer.concat([
    Buffer.from("globalThis.AudioContext=undefined;globalThis.webkitAudioContext=undefined;\n"),
    pack.files["game.js"],
  ])};
  const meta=pack.manifest.files.map(f=>({...f,bytes:files[f.path].length,sha256:hash(files[f.path])}));
  const manifest={...pack.manifest,files:meta,buildSha256:hash(canonical(meta))};
  const signature={...pack.signature,value:sign(null,Buffer.from(canonical(manifest)),signingKey).toString("base64url")};
  return {files,manifest,signature};
}
test("real Chromium output: distinguish reward and failure, verify mute, reject silent game with working reference",
  {skip:!process.env.FACTORY_BROWSER_EXECUTABLE||process.env.FACTORY_AUTOQA_AUDIO!=="1",timeout:180000},async t=>{
  const compiler=generateKeyPairSync("ed25519"),qa=generateKeyPairSync("ed25519");
  const bp=blueprintExamples["route-choice"],ordinary=compileBlueprint(bp,{signingKey:compiler.privateKey});
  for(const type of ["audible","missing"]){
    const artifact=type==="audible"?ordinary:silentTestFixture(ordinary,compiler.privateKey);
    const binding={projectId:"audio-project",tenantId:"fixture-studio",versionId:"v-"+type,ownerEpoch:1,
      artifactId:"artifact-"+type,buildSha256:artifact.manifest.buildSha256,rulesetId:artifact.manifest.rulesetId};
    const plan=makePlan({binding,blueprint:bp,seeds,runId:"real-audio-"+type,createdAt:Date.now(),audioRequired:true});
    const receipt=await captureRun({plan,artifact,artifactVerificationKey:compiler.publicKey,captureSigningKey:qa.privateKey,
      onDiagnostic:r=>t.diagnostic(type+" "+JSON.stringify(r))});
    const proof=verifyReceipt(receipt,{plan,verificationKey:qa.publicKey});
    assert.equal(proof.manifest.kind,"CHROMIUM_CAPTURE",type+" "+JSON.stringify(proof.manifest.failure));
    assert.equal(proof.audioHashes.length,5);
    assert.ok(proof.audio.measures.reference.peakDbfs>-40,JSON.stringify(proof.audio.measures));
    assert.ok(proof.audio.measures.muted.windowPeakDbfs<-52,JSON.stringify(proof.audio.measures));
    if(type==="audible"){
      assert.equal(proof.audio.status,"PASS",JSON.stringify(proof.audio));
      assert.ok(proof.audio.measures.reward.trendHz>=70,JSON.stringify(proof.audio.measures));
      assert.ok(proof.audio.measures.nonreward.trendHz<=0,JSON.stringify(proof.audio.measures));
    }else{
      assert.equal(proof.audio.status,"REWORK_RECOMMENDED",JSON.stringify(proof.audio));
      assert.ok(proof.audio.failureCodes.includes("AUDIO_REWARD_MISSING"),JSON.stringify(proof.audio));
    }
    const damaged=Buffer.from(receipt.files["audio-reward.s16le"],"base64");
    damaged[2034]^=0x10;
    assert.throws(()=>verifyReceipt({...receipt,files:{...receipt.files,"audio-reward.s16le":damaged.toString("base64")}},
      {plan,verificationKey:qa.publicKey}),/Captured bytes do not match/);
  }
});
