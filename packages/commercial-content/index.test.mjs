import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import * as platform from '../commercial-platform/index.mjs';
import * as production from '../commercial-production/index.mjs';
import * as gateway from '../commercial-gateway/index.mjs';
import {blueprintExamples,compileBlueprint,verifyArtifact} from '../blueprint-engine/index.mjs';
import {demoCandidates} from '../greenlight/index.mjs';
import {CONTENT_RECEIPT_FORMAT,handle,install,resolveBuildInput,validateProductionPlan} from './index.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('PRAGMA foreign_keys=ON');
  for(const m of [platform,production,gateway,{install}])m.install(db);
  const base={db,now:1_000_000,vaultKey:randomBytes(32),allowedProviders:['test-vendor'],
    routes:[{provider:'test-vendor',endpoint:'https://provider.example.com/content',purposes:['CONCEPT'],classifications:['INTERNAL'],maxCredits:50}],
    creditEnabled:true,dispatchEnabled:true,resolveProject:id=>production.lookupProject(db,id),
    fail(code,message,status){throw Object.assign(Error(message),{code,status});}};
  const user=(role,userId=role,tenantId='studio')=>({...base,actor:{role,userId,tenantId}});
  const intake=batchId=>production.handle(user('owner'),'production.intake',{batchId,coderId:'operator',candidates:demoCandidates()}).project;
  const bind=p=>({projectId:p.id,versionId:p.versionId,revision:p.revision});
  const plan=p=>({schemaVersion:1,candidateId:p.candidateId,title:'仓位训练',family:'crate-push',
    objective:'推进各个箱子进入指定仓位。',decisionHypothesis:'记住对称仓位，再决定第一步的推进方向。',
    levels:[{levelId:'intro',objective:'完成两个箱子的入仓。',blueprint:blueprintExamples['crate-push']}]});
  return {db,user,intake,bind,plan};
}
const expected=(fn,code)=>assert.throws(fn,error=>error.code===code);

test('real locked proposal → typed plan → exact level → signed pure-data playable artifact',t=>{
  const {db,user,intake,bind,plan}=fixture(t),p=intake('batch-first'),ctx=user('operator');
  const spec=plan(p);
  const res=handle(ctx,'content.register',{...bind(p),plan:spec}).plan;
  assert.equal(res.candidateId,p.candidateId);
  assert.equal(res.sourceGateway,null);
  assert.equal(res.evidenceScope,'DESIGN_HYPOTHESIS_NOT_MARKET_OR_PLAYER_EVIDENCE');
  assert.ok(res.assessment.every(x=>x.checks.deterministicReplay));
  const selected={...bind(p),contentPlanId:res.planId,levelId:'intro'};
  const value=resolveBuildInput(ctx,selected);
  assert.equal(value.planSha256,res.planSha256);
  assert.deepEqual(value.blueprint,blueprintExamples['crate-push']);
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const artifact=compileBlueprint(value.blueprint,{signingKey:privateKey});
  assert.equal(artifact.manifest.family,'crate-push');
  assert.equal(verifyArtifact(artifact,{verificationKey:publicKey}),true);
  assert.equal(resolveBuildInput(user('operator','operator','other'),selected),null);
  assert.equal(resolveBuildInput(ctx,{...selected,levelId:'unknown'}),null);
  assert.equal(resolveBuildInput(ctx,{...selected,versionId:'stale'}),null);
  assert.equal(handle(user('reviewer'),'content.get',selected).plan.planId,res.planId);
  assert.deepEqual(handle(ctx,'content.get',selected).spec,spec);
  assert.throws(()=>db.prepare("UPDATE comm_content_plans SET plan='{}' WHERE id=?").run(res.planId),/immutable/);
  expected(()=>handle(ctx,'content.register',{...bind(p),plan:spec}),'CONTENT_PLAN_IMMUTABLE');
});

test('stored gateway output must bind to the exact approved request and locked project, then be typed',async t=>{
  const {user,intake,bind,plan}=fixture(t);
  const ctx=user('operator'),owner=user('owner'),worker=user('worker');
  const p=intake('batch-provider'),other=intake('batch-other');
  const prepared=handle(ctx,'content.prompt',bind(p));
  const prompt=JSON.parse(prepared.prompt);
  assert.equal(prepared.outbound,false);
  assert.equal(prompt.proposal.candidateId,p.candidateId);
  assert.equal(Object.hasOwn(prompt.proposal,'source'),false);
  const vault=platform.handle(owner,'vault.set',{name:'fixture',provider:'test-vendor',secret:'provided-for-fixture-only'});
  platform.handle(owner,'billing.credit',{amount:100,reference:'fixture-credit'});
  const {job}=gateway.handle(ctx,'gateway.create',{provider:'test-vendor',credentialId:vault.id,
    reference:prepared.reference,purpose:'CONCEPT',classification:'INTERNAL',amount:1,prompt:prepared.prompt});
  expected(()=>handle(ctx,'content.register',{...bind(p),gatewayJobId:job.id}),'CONTENT_PROVIDER_UNVERIFIED');
  gateway.handle(owner,'gateway.approve',{jobId:job.id,confirm:true,classification:'INTERNAL'});
  const response=await gateway.processOne(worker,async(url,request)=>{
    assert.equal(new URL(url).hostname,'provider.example.com');
    const {jobId,input}=JSON.parse(request.body);assert.equal(input,prepared.prompt);
    return new Response(JSON.stringify({jobId,status:'SUCCEEDED',receiptId:'fixture-not-live',output:{
      format:CONTENT_RECEIPT_FORMAT,bindingSha256:prepared.bindingSha256,plan:plan(p)}}),
      {headers:{'content-type':'application/json'}});
  });
  assert.equal(response.job.state,'SUCCEEDED');
  expected(()=>handle(ctx,'content.register',{...bind(other),gatewayJobId:job.id}),'CONTENT_PROVIDER_BINDING');
  const res=handle(ctx,'content.register',{...bind(p),gatewayJobId:job.id}).plan;
  assert.equal(res.sourceGateway.id,job.id);
  assert.equal(res.sourceGateway.sha256,response.job.resultSha256);
});

test('plans cannot declare code, foreign proposal, duplicate/reskinned levels or fabricated evidence',t=>{
  const {user,intake,bind,plan}=fixture(t);
  const p=intake('batch-negative'),spec=plan(p),c=user('operator');
  assert.throws(()=>validateProductionPlan({...spec,evidencePassed:true}),/exact JSON fields/);
  assert.throws(()=>validateProductionPlan({...spec,candidateId:'other'},{candidateId:p.candidateId}),/binding/);
  assert.throws(()=>validateProductionPlan({...spec,levels:[{...spec.levels[0],
      blueprint:{...spec.levels[0].blueprint,script:'script'}}]}),/Invalid level blueprint/);
  const clone={...spec.levels[0],levelId:'duplicate',blueprint:{...spec.levels[0].blueprint,id:'reskin',seed:111}};
  assert.throws(()=>validateProductionPlan({...spec,levels:[...spec.levels,clone]}),/actual rules/);
  expected(()=>handle(c,'content.register',{...bind(p),revision:0,plan:spec}),'STALE_REVISION');
  expected(()=>handle(user('reviewer'),'content.register',{...bind(p),plan:spec}),'CONTENT_FORBIDDEN');
});

test('a campaign compilation pins all three locked content levels and cannot be requested as a single level or foreign tenant',async t=>{
  const {db,user,intake,bind}=fixture(t),p=intake('batch-campaign');
  const {campaignExample}=await import('../blueprint-engine/index.mjs');
  const blueprints=await import('../commercial-blueprints/index.mjs');
  blueprints.install(db);
  const example=campaignExample(),{privateKey,publicKey}=generateKeyPairSync('ed25519');
  const active={...user('operator'),blueprintSigningKey:privateKey,blueprintVerificationKey:publicKey};
  active.resolveContentInput=input=>resolveBuildInput(active,input);
  const spec={schemaVersion:1,candidateId:p.candidateId,title:example.title,family:example.levels[0].blueprint.family,
    objective:'完成三关并保留真实进展。',decisionHypothesis:'按可见路况改变选择有稳定收益。',
    levels:example.levels.map(({id,blueprint})=>({levelId:id,objective:'通过本关且不使用广告。',blueprint}))};
  const contentPlanId=handle(active,'content.register',{...bind(p),plan:spec}).plan.id;
  const input={...bind(p),contentPlanId,campaign:true};
  expected(()=>blueprints.handle(active,'blueprint.register',{...input,levelId:spec.levels[0].levelId}),'BAD_INPUT');
  assert.equal(resolveBuildInput(user('operator','operator','other'),input),null);
  const {artifact}=blueprints.handle(active,'blueprint.register',input);
  assert.equal(artifact.manifest.campaign.sha256,artifact.sourceDigest);
  assert.deepEqual(artifact.manifest.campaign.levels.map(x=>x.id),spec.levels.map(x=>x.levelId));
  const trusted=blueprints.verifiedBlueprintSource(active,{...input,artifactId:artifact.id,buildSha256:artifact.buildSha256,rulesetId:artifact.rulesetId});
  assert.deepEqual(trusted.campaign,example);
  assert.equal(trusted.artifact.campaignSha256,artifact.sourceDigest);
  assert.notEqual(artifact.manifest.blueprintSha256,artifact.sourceDigest);
  expected(()=>blueprints.handle(active,'blueprint.register',input),'ARTIFACT_IMMUTABLE');
});
