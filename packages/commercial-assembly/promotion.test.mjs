import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {fixture,owner,operator,reviewer,outsider} from './fixture.mjs';
import {decodePromotedAssemblyArtifact,resolvePromotedAssembly,getPromotedAssemblyPackage,verifyPromotedDeliverable} from './index.mjs';
import {lookupAutoQaLedger} from '../commercial-production/index.mjs';
import {digest} from './compose.mjs';
import * as engine from '../blueprint-engine/index.mjs';
const code=x=>e=>e.code===x;

test('real production promotion pins exact signed H5 and invalidates inherited approvals and original receipt',t=>{
  const f=fixture({realProduction:true,assets:['cover','player','hazard']}); t.after(()=>f.db.close());
  const base=f.p,a=f.run(operator,'build',f.build).assembly;
  const move={revision:base.revision,assemblyId:a.id,buildSha256:a.buildSha256,changeNote:'Product art fixture'};
  assert.throws(()=>f.production(operator,'promote_assembly',move),code('PRODUCTION_ROLE_REQUIRED'));
  const next=f.production(owner,'promote_assembly',move),p=next.project;
  assert.equal(p.state,'QUALITY_PENDING');
  assert.equal(p.approvalId,null);assert.equal(p.qualityStatus,null);assert.equal(next.version.graybox,null);
  assert.notEqual(p.versionId,base.versionId);assert.notEqual(p.artifactId,base.artifactId);
  assert.equal(next.version.parentId,base.versionId);
  assert.equal(next.version.ledger.scope,'REUSED_DESIGN_NOT_INHERITED_APPROVAL');
  const linked=lookupAutoQaLedger(f.db,p.id);
  assert.deepEqual(linked.seeds,f.testSeeds);
  const q={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,artifactId:p.artifactId};
  const pack=getPromotedAssemblyPackage(f.ctx(),q);
  const verify={verificationKey:f.adapter.assemblyVerificationKey,binding:linked,sourceDigest:linked.sourceDigest};
  const decoded=decodePromotedAssemblyArtifact(pack,verify);
  assert.ok(decoded);assert.match(decoded.files['index.html'].toString(),/gf-art-cover/u);
  assert.equal(decoded.promotion.manifest.packageSha256,a.packageSha256);
  const qa=f.autoQa(reviewer,'create',{...q,audioRequired:true}).run;
  assert.equal(qa.plan.audioRequired,true);assert.equal(qa.plan.binding.buildSha256,a.buildSha256);
  assert.throws(()=>f.production(owner,'promote_assembly',move),code('PRODUCTION_REVISION_CONFLICT'));
  assert.equal(resolvePromotedAssembly(f.ctx(outsider),q),null);
  assert.equal(resolvePromotedAssembly(f.ctx(),{...q,versionId:base.versionId}),null);
  assert.equal(decodePromotedAssemblyArtifact(pack,{...verify,verificationKey:generateKeyPairSync('ed25519').publicKey}),null);
  const stored=JSON.parse(Buffer.from(pack.base64,'base64'));
  stored.files['style.css']=Buffer.from('tampered').toString('base64');
  assert.equal(decodePromotedAssemblyArtifact(stored,verify),null);
  const prior=f.production(reviewer,'get',{projectId:p.id});
  assert.equal(prior.versions[0].decision.id,base.approvalId);
  assert.equal(prior.versions[1].decision,null);
});

test('same-target acoustic QA and independent human approval are mandatory; revoked art denies fresh bytes',t=>{
  const f=fixture({realProduction:true,assets:['cover','player']});t.after(()=>f.db.close());
  const a=f.run(operator,'build',f.build).assembly;
  const {project:p}=f.production(owner,'promote_assembly',{revision:f.p.revision,assemblyId:a.id,buildSha256:a.buildSha256,changeNote:'Art derivative'});
  const q={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,artifactId:p.artifactId};
  const rights=f.rules.get('rights-cover');
  rights.verified=false;assert.equal(resolvePromotedAssembly(f.ctx(),q),null);
  rights.verified=true;
  const live=resolvePromotedAssembly(f.ctx(),q);
  const delivery={kind:'PLAYABLE_PACKAGE',filename:a.filename,sha256:a.packageSha256,bytes:live.zip};
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:p}),false);
  const review={...q,revision:p.revision,assessment:f.score()};
  assert.throws(()=>f.production(reviewer,'quality',review),code('PRODUCTION_INDEPENDENCE_REQUIRED'));
  const freshReviewer={...reviewer,userId:'fresh-capture-reviewer'};
  assert.throws(()=>f.production(freshReviewer,'quality',review),code('PRODUCTION_AUTOQA_REQUIRED'));
  // Isolated stub of the capture authority for testing production dispatch only.
  const receipt={runId:'target-qa-receipt',status:'PASS_FOR_REVIEW',scope:'CHROMIUM_SYNTHETIC_PLAY',
    adjudication:'INDEPENDENT_REVIEW_REQUIRED',evidenceSha256:digest('test screenshot manifest'),
    receiptSha256:digest('test capture digest'),binding:{tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,...q},
    sourceDigest:live.sourceDigest,metrics:{firstRewardMs:[400,500,400],idleWins:0,skillNetProgress:[9,9,9],randomNetProgress:[2,2,2]},failureCodes:[]};
  f.adapter.resolveAutoQaReport=()=>({...receipt,binding:{...receipt.binding,versionId:f.p.versionId}});
  assert.throws(()=>f.production(freshReviewer,'quality',{...review,autoQaRunId:receipt.runId}),code('PRODUCTION_AUTOQA_MISMATCH'));
  f.adapter.resolveAutoQaReport=()=>receipt;
  assert.throws(()=>f.production(freshReviewer,'quality',{...review,autoQaRunId:receipt.runId}),code('PRODUCTION_AUTOQA_AUDIO_REQUIRED'));
  receipt.audio={status:'PASS',scope:'RENDERED_DIGITAL_LOOPBACK_ONLY'};
  receipt.audioHashes=['reference','reward','nonreward','idle','muted'].map(id=>({path:'audio-'+id+'.s16le',sha256:digest(id),bytes:64000}));
  const {project:passed}=f.production(freshReviewer,'quality',{...review,autoQaRunId:receipt.runId});
  assert.equal(passed.state,'WAITING_PLAYTEST');assert.equal(passed.approvalId,null);
  const approved=f.production(owner,'decide',{...q,revision:passed.revision,qualityId:passed.qualityId,
    reason:'Independent synthetic fixture',decision:'SELF_USE',subjectId:'fixture-studio'}).project;
  assert.notEqual(approved.approvalId,f.p.approvalId);
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:approved}),true);
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:approved,bytes:Buffer.from('unrelated')}),false);
  assert.throws(()=>f.production(owner,'promote_assembly',{...q,revision:approved.revision,assemblyId:a.id,changeNote:'no cycles'}),code('PRODUCTION_ASSEMBLY_CYCLE'));
  f.adapter.authorizeAssemblyDownload=(entry,actor)=>entry.versionId===p.versionId&&entry.buildSha256===p.buildSha256&&actor.userId===owner.userId;
  const downloaded=f.run(owner,'get_promoted',{...q,download:true}).package;
  assert.equal(digest(Buffer.from(downloaded.base64,'base64')),a.packageSha256);
});

test('campaign assembly preserves all signed levels and withholds the new package until independent three-level review',t=>{
  const f=fixture({realProduction:true,campaign:engine.campaignExample()});t.after(()=>f.db.close());
  const a=f.run(operator,'build',f.build).assembly,base=f.p;
  const facts=f.base.manifest.campaign;
  assert.deepEqual(a.manifest.campaign,facts);
  assert.equal(facts.levels.length,3);
  assert.ok(a.manifest.coverage.every(row=>JSON.stringify(row.appliesToLevelIds)===JSON.stringify(facts.levels.map(l=>l.id))));
  const move={revision:base.revision,assemblyId:a.id,buildSha256:a.buildSha256,changeNote:'Three-level art pass fixture'};
  const trustedSource=f.adapter.resolveAssemblyBlueprintSource;
  f.adapter.resolveAssemblyBlueprintSource=x=>{const s=trustedSource(x);return {...s,campaign:{...s.campaign,title:'Unapproved replacement campaign'}};};
  assert.throws(()=>f.production(owner,'promote_assembly',move),code('ASSEMBLY_PROMOTION_BLUEPRINT_UNVERIFIED'));
  f.adapter.resolveAssemblyBlueprintSource=trustedSource;
  const {project:p}=f.production(owner,'promote_assembly',move);
  assert.equal(p.campaignSha256,facts.sha256);
  assert.equal(p.state,'QUALITY_PENDING');assert.equal(p.approvalId,null);
  const q={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,artifactId:p.artifactId};
  const live=resolvePromotedAssembly(f.ctx(),q);
  assert.deepEqual(live.campaign,f.campaign);assert.deepEqual(live.blueprint,f.campaign.levels[0].blueprint);
  assert.equal(live.promotion.sourceDigest,facts.sha256);
  const packed=getPromotedAssemblyPackage(f.ctx(),q);
  const verificationKey=f.adapter.assemblyVerificationKey,binding=lookupAutoQaLedger(f.db,p.id);
  assert.ok(decodePromotedAssemblyArtifact(packed,{verificationKey,binding,sourceDigest:facts.sha256}));
  assert.equal(decodePromotedAssemblyArtifact(packed,{verificationKey,binding,sourceDigest:facts.levels[0].blueprintSha256}),null);
  const decoded=JSON.parse(Buffer.from(packed.base64,'base64'));
  decoded.manifest.campaign.levels.reverse();
  assert.equal(decodePromotedAssemblyArtifact(decoded,{verificationKey,binding,sourceDigest:facts.sha256}),null);
  const review={...q,revision:p.revision,assessment:f.score(),campaignRunId:f.campaignQa(p).runId};
  const independent={...reviewer,userId:'new-campaign-reviewer'};
  f.adapter.resolveCampaignReport=id=>id===review.campaignRunId?f.campaignQa(base):null;
  assert.throws(()=>f.production(independent,'quality',review),code('PRODUCTION_CAMPAIGN_QA_MISMATCH'));
  // Fixture authority stands in for real three-level capture in this state-machine test.
  f.adapter.resolveCampaignReport=id=>id===review.campaignRunId?f.campaignQa(p):null;
  assert.throws(()=>f.production(reviewer,'quality',review),code('PRODUCTION_INDEPENDENCE_REQUIRED'));
  const {project:reviewed}=f.production(independent,'quality',review);
  assert.equal(reviewed.state,'WAITING_PLAYTEST');assert.equal(reviewed.approvalId,null);
  const delivery={kind:'PLAYABLE_PACKAGE',filename:a.filename,sha256:a.packageSha256,bytes:live.zip};
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:reviewed}),false);
  assert.throws(()=>f.production(owner,'decide',{...q,revision:reviewed.revision,qualityId:reviewed.qualityId,
    reason:'Synthetic fixture no commerce',decision:'LISTING'}),code('PRODUCTION_LISTING_SCOPE'));
  const decide=()=>f.production(owner,'decide',{...q,revision:reviewed.revision,qualityId:reviewed.qualityId,
    reason:'Synthetic independently scoped fixture only',decision:'SELF_USE',subjectId:'fixture-studio'});
  f.rules.get('rights-cover').verified=false;
  assert.throws(decide,code('PRODUCTION_CAMPAIGN_ART_UNVERIFIED'));
  f.rules.get('rights-cover').verified=true;
  const {project:approved}=decide();
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:approved}),true);
  f.rules.get('rights-cover').verified=false;
  assert.equal(verifyPromotedDeliverable(f.ctx(),{...delivery,project:approved}),false);
});
