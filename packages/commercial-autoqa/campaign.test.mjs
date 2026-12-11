import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {campaignExample,compileCampaign} from '../blueprint-engine/index.mjs';
import {captureCampaign,makeCampaignPlan,sealCampaign,verifyCampaignReceipt} from './campaign.mjs';

const compiler=generateKeyPairSync('ed25519'), collector=generateKeyPairSync('ed25519');
function fixture(name,weak=false){
  const campaign=structuredClone(campaignExample());
  if(weak)campaign.levels[0].blueprint.rules.obstacleRate=20;
  const artifact=compileCampaign(campaign,{signingKey:compiler.privateKey});
  const {buildSha256,rulesetId}=artifact.manifest;
  const plan=makeCampaignPlan({campaign,runId:`campaign-${name}`,createdAt:Date.now(),
    binding:{tenantId:'test-studio',ownerEpoch:1,projectId:'campaign-test',versionId:`test-${name}`,
      artifactId:`artifact-${name}`,buildSha256,rulesetId}});
  return {plan,artifact};
}
const bind=plan=>({plan,verificationKey:collector.publicKey});
async function run({plan,artifact},diagnostics=[]){
  const receipt=await captureCampaign({plan,artifact,artifactVerificationKey:compiler.publicKey,
    captureSigningKey:collector.privateKey,onDiagnostic:e=>diagnostics.push(String(e?.stack??e))});
  return {receipt,report:verifyCampaignReceipt(receipt,bind(plan))};
}

test('campaign receipt is scoped to complete blueprint, run/build and a distinct collector, even when infrastructure unavailable',async()=>{
  const {plan,artifact}=fixture('scope');
  assert.deepEqual(plan.levels.map(x=>x.seed),[27011,27022,27033]);
  assert.equal(plan.firstRewardLimitMs,10000);
  assert.equal(plan.skillRatioMinimum,1.6);
  const fail=sealCampaign({plan,observedAt:Date.now(),browser:null,failure:{code:'BROWSER_UNAVAILABLE'},signingKey:collector.privateKey});
  assert.equal(verifyCampaignReceipt(fail,bind(plan)).status,'RETRY_INFRA');
  assert.throws(()=>verifyCampaignReceipt(fail,bind(fixture('other').plan)),/not pinned/);
  assert.throws(()=>verifyCampaignReceipt(fail,{plan,verificationKey:compiler.publicKey}),/Unverified/);
  assert.throws(()=>verifyCampaignReceipt(fail,bind({...plan,skillRatioMinimum:1.5})),/threshold drift/);
  await assert.rejects(captureCampaign({plan,artifact,artifactVerificationKey:compiler.publicKey,captureSigningKey:compiler.privateKey}),
    /INDEPENDENT_SIGNER/);
  const weak=fixture('original-weak',true);
  await assert.rejects(captureCampaign({plan,artifact:weak.artifact,artifactVerificationKey:compiler.publicKey,
    captureSigningKey:collector.privateKey}),/BUILD_UNVERIFIED/);
});

test('signed real browser campaign clears both runs and measures matched strategy, growth, reward and audio',
  {skip:process.env.FACTORY_CAMPAIGN_BROWSER!=='1',timeout:140000},async()=>{
  const current=fixture('acceptance'),diagnostics=[];
  const {receipt,report}=await run(current,diagnostics);
  assert.equal(report.status,'PASS_FOR_REVIEW',JSON.stringify({failureCodes:report.failureCodes,diagnostics}));
  assert.equal(report.metrics.skillWins,3);
  assert.equal(report.metrics.idleWins,0);
  assert.deepEqual(report.metrics.skillNetProgress,[4,6,8]);
  assert.deepEqual(report.metrics.randomNetProgress,[2,4,5]);
  assert.equal(report.metrics.adTouches,0);
  assert.equal(report.metrics.externalRequests,0);
  assert.equal(report.metrics.firstRewardMs.length,3);
  assert.ok(report.metrics.firstRewardMs.every(t=>t!==null&&t<=10000));
  assert.equal(report.metrics.growth.shieldEffect,true);
  assert.equal(report.metrics.growth.boostBenefit,true);
  assert.deepEqual(report.metrics.growth.secondRun.summary,{status:'complete',run:2,wins:3});
  assert.deepEqual(report.metrics.growth.earned,{balance:6,unlocked:false,shield:'locked',boost:'locked',boostUnlocked:false});
  assert.deepEqual(report.metrics.growth.unlocked,{balance:0,unlocked:true,shield:'locked',boost:'locked',boostUnlocked:true});
  assert.deepEqual(report.metrics.growth.reloaded,{balance:0,unlocked:true,shield:'ready',boost:'ready',boostUnlocked:true});
  assert.equal(report.metrics.growth.secondRun.endingWallet,6);
  assert.equal(report.levelEvidenceSha256.length,3);
  assert.equal(report.metrics.growth.secondRun.levelEvidenceSha256.length,3);
  assert.equal(report.audio.status,'PASS');
  assert.equal(report.audio.location,'CAMPAIGN_LAUNCH_LEVEL');
  assert.equal(report.audioHashes.length,5);
  assert.equal(report.frames.length,21);
  const {manifest:m}=receipt, rawFiles=Object.fromEntries(Object.entries(receipt.files).map(([name,b64])=>[name,Buffer.from(b64,'base64')]));
  const tampered=structuredClone(receipt),pcm=tampered.files['audio-reward.s16le'];
  tampered.files['audio-reward.s16le']=(pcm[0]==='A'?'B':'A')+pcm.slice(1);
  assert.throws(()=>verifyCampaignReceipt(tampered,bind(current.plan)),/bytes or format mismatch/);
  const png=structuredClone(receipt);
  png.files['level-3-skill-end.png']=png.files['level-1-skill-end.png'];
  assert.throws(()=>verifyCampaignReceipt(png,bind(current.plan)),/frame encoding|bytes or format/);
  const silentEvidence=sealCampaign({plan:current.plan,observedAt:m.observedAt,browser:m.browser,observations:m.observations,
    files:Object.fromEntries(Object.entries(rawFiles).filter(([name])=>name.endsWith('.png'))),signingKey:collector.privateKey});
  const denied=verifyCampaignReceipt(silentEvidence,bind(current.plan));
  assert.equal(denied.status,'REWORK_RECOMMENDED');
  assert.ok(denied.failureCodes.includes('CAMPAIGN_AUDIO_NOT_CAPTURED'));
  const partial=structuredClone(m.observations);
  partial.growth.secondRun.levels=partial.growth.secondRun.levels.slice(0,2);
  const grown=sealCampaign({plan:current.plan,observedAt:m.observedAt,browser:m.browser,observations:partial,
    files:rawFiles,audio:m.audio,signingKey:collector.privateKey});
  assert.ok(verifyCampaignReceipt(grown,bind(current.plan)).failureCodes.includes('GROWTH_SECOND_RUN_NOT_COMPLETED'));
  const lost=structuredClone(m.observations);
  lost.growth.reloaded.balance=1;lost.growth.reloaded.unlocked=false;
  const cheated=sealCampaign({plan:current.plan,observedAt:m.observedAt,browser:m.browser,observations:lost,
    files:rawFiles,audio:m.audio,signingKey:collector.privateKey});
  assert.ok(verifyCampaignReceipt(cheated,bind(current.plan)).failureCodes.includes('CAMPAIGN_GROWTH_NOT_PERSISTENT'));
  console.log(JSON.stringify({buildSha256:report.binding.buildSha256,evidenceSha256:report.evidenceSha256,
    frameCount:report.frames.length,levelWins:report.metrics.skillWins,firstRewardMs:report.metrics.firstRewardMs,
    ratio:report.metrics.ratio,agedWins:report.metrics.growth.secondRun.verifiedWins,campaignAudio:report.audio.status}));
});

test('fixed original weaker authored campaign remains a real matched browser QA failure at unchanged rubric',
  {skip:process.env.FACTORY_CAMPAIGN_BROWSER!=='1',timeout:140000},async()=>{
  const diagnostics=[];
  const {report}=await run(fixture('negative',true),diagnostics);
  assert.deepEqual(diagnostics,[]);
  assert.equal(report.status,'REWORK_RECOMMENDED');
  assert.ok(report.failureCodes.includes('CAMPAIGN_LOW_SKILL_DELTA'));
  assert.equal(report.metrics.skillWins,3);
  assert.equal(report.metrics.ratio,1.5);
});
