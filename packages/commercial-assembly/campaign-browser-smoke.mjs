// Optional internal acceptance: actual art-assembled campaign bytes, Chromium and digital loopback.
// SQLite authority, art rights, and human review inputs are synthetic test fixtures.
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {campaignExample} from '../blueprint-engine/index.mjs';
import {makeCampaignPlan,captureCampaign,verifyCampaignReceipt} from '../commercial-autoqa/campaign.mjs';
import {fixture,operator,owner,reviewer} from './fixture.mjs';
import {getPromotedAssemblyPackage,resolvePromotedAssembly,verifyPromotedDeliverable} from './index.mjs';

const f=fixture({realProduction:true,campaign:campaignExample()});
try{
  const a=f.run(operator,'build',f.build).assembly;
  const {project:p}=f.production(owner,'promote_assembly',{revision:f.p.revision,assemblyId:a.id,buildSha256:a.buildSha256,
    changeNote:'Internal art-assembled campaign verification fixture'});
  const binding={tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,artifactId:p.artifactId,
    buildSha256:p.buildSha256,rulesetId:p.rulesetId};
  const live=resolvePromotedAssembly(f.ctx(),binding);
  assert.equal(live?.sourceDigest,p.campaignSha256);
  const plan=makeCampaignPlan({binding,campaign:live.campaign,runId:'browser-art-campaign-'+p.versionId,createdAt:f.adapter.now});
  const worker={...owner,role:'worker',userId:'separate-campaign-capture-worker'};
  const packaged=getPromotedAssemblyPackage(f.ctx(worker),binding);
  const signer=generateKeyPairSync('ed25519');
  const receipt=await captureCampaign({plan,artifact:packaged,artifactVerificationKey:f.adapter.assemblyVerificationKey,
    captureSigningKey:signer.privateKey,now:()=>f.adapter.now+100,
    onDiagnostic:e=>console.error(e?.message??e)});
  const report=verifyCampaignReceipt(receipt,{plan,verificationKey:signer.publicKey,now:f.adapter.now+100});
  const view={status:report.status,scope:report.scope,audioStatus:report.audio?.status??null,levels:report.levelEvidenceSha256.length,
    screenshots:report.frames?.length??0,pcmClips:report.audioHashes?.length??0,failureCodes:report.failureCodes,
    skillRatio:report.metrics?.ratio??null,skillWins:report.metrics?.skillWins??null,idleWins:report.metrics?.idleWins??null,
    buildSha256:report.binding.buildSha256,versionId:report.binding.versionId};
  console.log(JSON.stringify(view));
  const screenshot=process.env.FACTORY_SCREENSHOTS;
  if(screenshot){
    await mkdir(screenshot,{recursive:true});
    for(const name of ['level-1-skill-start.png','level-3-skill-end.png','growth-unlocked.png']){
      if(report.frames?.some(frame=>frame.path===name)){
        await writeFile(join(screenshot,'assembled-campaign-'+name),Buffer.from(receipt.files[name],'base64'));
      }
    }
  }
  assert.equal(report.status,'PASS_FOR_REVIEW','authored complete campaign should satisfy the fixed preflight rubric');
  assert.equal(report.levelEvidenceSha256.length,3);
  assert.equal(report.audio?.status,'PASS');assert.equal(report.audioHashes?.length,5);
  assert.equal(report.binding.buildSha256,a.buildSha256);
  // Keep actual signed technical facts separate from simulated reviewer judgments.
  f.adapter.resolveCampaignReport=id=>id===report.runId?report:null;
  const independent={...reviewer,userId:'separate-campaign-quality-fixture'};
  const {project:reviewed}=f.production(independent,'quality',{...binding,revision:p.revision,assessment:f.score(),campaignRunId:report.runId});
  assert.equal(reviewed.state,'WAITING_PLAYTEST');assert.equal(reviewed.approvalId,null);
  const delivery={kind:'PLAYABLE_PACKAGE',filename:a.filename,sha256:a.packageSha256,bytes:live.zip};
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:reviewed}),false);
  const decision={...binding,revision:reviewed.revision,qualityId:reviewed.qualityId,reason:'Synthetic decision fixture only'};
  assert.throws(()=>f.production(owner,'decide',{...decision,decision:'LISTING'}),err=>err.code==='PRODUCTION_LISTING_SCOPE');
  const {project:approved}=f.production(owner,'decide',{...decision,decision:'SELF_USE',subjectId:'test-studio'});
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:approved}),true);
  console.log(JSON.stringify({state:approved.state,fixtureOnly:true,humanPlaytest:false,externalRelease:false,packageSha256:a.packageSha256}));
}finally{f.db.close();}
