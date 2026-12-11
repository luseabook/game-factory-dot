import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { blueprintExamples,compileBlueprint,verifyArtifact,BLUEPRINT_RULESET_ID } from '../blueprint-engine/index.mjs';
import * as autoqa from '../commercial-autoqa/index.mjs';
import { digest,expectedReplay } from '../commercial-autoqa/plan.mjs';
import { AUDIO_CASES,AUDIO_CAPTURE_PROFILE,AUDIO_RATE,audioPath,deriveAudioFixture } from '../commercial-autoqa/audio.mjs';
import * as production from '../commercial-production/index.mjs';
import { install,handle,validateRepairProposal,linkRepairVersion,lookupRepairSeeds } from './index.mjs';

const tenantId='test-studio',projectId='repair-project',ownerEpoch=1,time=Date.UTC(2026,9,5,12),stamp=new Date(time).toISOString();
const owner={tenantId,userId:'test-owner',role:'owner'},worker={tenantId,userId:'test-capture-worker',role:'worker'};
const route={schemaVersion:1,id:'detour-tune',title:'绕道灯塔',family:'route-choice',seed:1,rules:{rounds:8,startEnergy:4,maxEnergy:12,target:5,obstacleRate:60}};
const crate={schemaVersion:1,id:'crate-tune',title:'箱子泊位',family:'crate-push',seed:1,rules:{grid:['#########','#..B...G#','#.......#','#P......#','#########'],moveLimit:8}};
const error=code=>e=>e.code===code;

function chunk(name,data){
  const len=Buffer.alloc(4),sum=Buffer.alloc(4),body=Buffer.concat([Buffer.from(name),data]);len.writeUInt32BE(data.length);
  let crc=0xffffffff;for(const b of body){crc^=b;for(let k=0;k<8;k++)crc=(crc&1)?(crc>>>1)^0xedb88320:crc>>>1;}
  sum.writeUInt32BE((crc^0xffffffff)>>>0);return Buffer.concat([len,body,sum]);
}
// Scope: signed protocol fixture, not a real capture claim. Physics outcomes themselves run the real engine.
const protocolRaster=(()=>{
  const header=Buffer.alloc(13);header.writeUInt32BE(390);header.writeUInt32BE(844,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((390*3+1)*844))),chunk('IEND',Buffer.alloc(0))]);
})();
function capture(plan,key,kind='BROWSER', alter){
  const normal=kind==='BROWSER';
  const matrix=normal?plan.cases.map(spec=>{
    const r=expectedReplay(plan.blueprint,spec);
    return {...spec,initial:r.initial,terminal:r.terminal,trace:r.trace.map((x,n)=>({...x,atMs:n*50+100})),pageErrors:[],overflowPx:0,idleElapsedMs:spec.policy==='IDLE'?400:null};
  }):[];
  alter?.(matrix);
  const browser=normal?{engine:'Chromium',version:'149.0.1.2',viewport:plan.viewport,touch:true,headless:true}:null;
  const frames=normal?Object.fromEntries(plan.cases.flatMap(spec=>['start','end'].map(s=>[`${spec.id}-${s}.png`,protocolRaster]))):{};
  let audio=null,audioFiles={};
  if(normal&&plan.audioRequired){
    const fixture=deriveAudioFixture(plan);
    const cases=fixture?AUDIO_CASES.map(id=>{
      const sampleOffset=6000,bytes=Buffer.alloc(2*48000),path=audioPath(id);
      // Independent signed fixture has a reference tone but no usable game reward cue.
      if(id==='reference')for(let j=0;j<9600;j++)bytes.writeInt16LE(Math.round(7000*Math.sin(2*Math.PI*440*j/AUDIO_RATE)),2*(sampleOffset+j));
      audioFiles[path]=bytes;
      return {id,path,sampleOffset,sampleRate:AUDIO_RATE,channels:1,
        action:id==='reward'||id==='muted'?fixture.rewardAction:id==='nonreward'?fixture.nonrewardAction:null,
        muteObserved:id==='reference'?null:id==='muted',before:id==='reference'?null:fixture.before,
        after:id==='reference'?null:id==='idle'?fixture.before:id==='nonreward'?fixture.nonrewardAfter:fixture.rewardAfter};
    }):[];
    audio={profile:AUDIO_CAPTURE_PROFILE,fixture,cases};
  }
  return autoqa.createReceipt({plan,observedAt:time+20,signingKey:key,browser,runs:matrix,frames,audio,audioFiles,failure:normal?null:{code:'COLLECTOR_FAILED'}});
}

function setup(t){
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');production.install(db);autoqa.install(db);install(db);install(db);
  t.after(()=>db.close());
  const captureSign=generateKeyPairSync('ed25519'),compiler=generateKeyPairSync('ed25519'),f={db,current:null,now:time,keyValid:true,sourceValid:true};
  db.prepare('INSERT INTO gf_prod_batches VALUES(?,?,?,?,?,?,?,?)').run('batch',tenantId,'public-batch',owner.userId,'a'.repeat(64),'{}','{}',stamp);
  db.prepare('INSERT INTO gf_prod_projects VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(projectId,tenantId,ownerEpoch,'batch','candidate-test','修复实验',owner.userId,1,'QUALITY_PENDING','fixture-version-0',stamp,stamp);
  const completedMap=new Map();
  function ctx(actor=owner){return {db,actor,now:f.now,
    fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});},
    resolveProject:id=>id===projectId?production.lookupProject(db,projectId):null,
    autoQaVerificationKey:f.keyValid?captureSign.publicKey:compiler.publicKey,
    resolveRepairBlueprint:binding=>{
      const v=completedMap.get(binding.versionId);
      if(!v||!f.sourceValid||!verifyArtifact(v.signed,{verificationKey:compiler.publicKey})||v.signed.manifest.buildSha256!==binding.buildSha256)return null;
      return {blueprint:v.blueprint,artifact:{...binding,artifactBound:true,sourceDigest:v.signed.manifest.blueprintSha256}};
    },
    resolveAutoQaInput:binding=>{
      const v=completedMap.get(binding.versionId);
      return v?{blueprint:v.blueprint,seeds:v.seeds,sourceDigest:v.signed.manifest.blueprintSha256}:null;
    }
  };}
  f.tx=(fn,actor=owner)=>{db.exec('BEGIN IMMEDIATE');try{const r=fn(ctx(actor));db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
  f.issue=(blueprint,{seeds=[1,2,3],kind='BROWSER',alter,attempts=0,audioRequired=false}={})=>{
    const id='fixture-version-'+(completedMap.size+1),artifactId=id+'-artifact',signed=compileBlueprint(blueprint,{signingKey:compiler.privateKey});
    completedMap.set(id,{blueprint,seeds,signed});
    const {buildSha256,blueprintSha256}=signed.manifest;
    const payload={build:{artifactId,buildSha256},ledger:{rulesetId:BLUEPRINT_RULESET_ID,sourceDigest:blueprintSha256,seeds:seeds.map(seed=>({seed})),appearance:{audioRequired:true}}};
    db.prepare('INSERT INTO gf_prod_versions VALUES(?,?,?,?,?,?,?,?)').run(id,projectId,tenantId,completedMap.size,null,attempts,JSON.stringify(payload),stamp);
    db.prepare("UPDATE gf_prod_projects SET version_id=?,state='QUALITY_PENDING',revision=revision+1 WHERE id=?").run(id,projectId);
    f.now=time+10;
    const planned=f.tx(c=>autoqa.handle(c,'autoqa.create',{projectId,versionId:id,artifactId,buildSha256,rulesetId:BLUEPRINT_RULESET_ID,audioRequired})).run;
    f.now=time+20;
    // Local signed protocol fixture; never presented as a real browser/device observation.
    const receipt=capture(planned.plan,captureSign.privateKey,kind,alter);
    const submitted=f.tx(c=>autoqa.handle(c,'autoqa.submit',{projectId,runId:planned.id,receipt}),worker).run;
    f.current=submitted;return submitted;
  };
  f.currentProject=()=>production.lookupProject(db,projectId);
  f.propose=(run=f.current,actor=owner)=>f.tx(c=>handle(c,'repair.propose',{projectId,revision:f.currentProject().revision,runId:run.id}),actor).proposal;
  f.authorize=(overrides={})=>{
    const p=f.currentProject(), row=db.prepare('SELECT payload FROM gf_prod_versions WHERE id=?').get(p.versionId);
    const payload=JSON.parse(row.payload);
    payload.quality={id:'independent-quality-'+p.versionId,verdict:'REWORK',assessment:{total:59},autoQa:{runId:f.current.id,status:'REWORK_RECOMMENDED',
      evidenceSha256:f.current.report.evidenceSha256,receiptSha256:f.current.report.receiptSha256,...overrides}};
    db.prepare('UPDATE gf_prod_versions SET payload=? WHERE id=?').run(JSON.stringify(payload),p.versionId);
    db.prepare("UPDATE gf_prod_projects SET state='REWORK_REQUIRED',revision=revision+1 WHERE id=?").run(projectId);
  };
  f.openChild=(proposal,sourceSha=proposal.newSourceDigest)=>{
    const p=f.currentProject(),id='repair-child',signed=compileBlueprint(proposal.blueprint,{signingKey:compiler.privateKey});
    assert.ok(verifyArtifact(signed,{verificationKey:compiler.publicKey}));
    const blueprint={artifactId:'new-authentic-artifact',buildSha256:signed.manifest.buildSha256,sourceDigest:sourceSha,rulesetId:BLUEPRINT_RULESET_ID};
    db.prepare('INSERT INTO gf_prod_versions VALUES(?,?,?,?,?,?,?,?)').run(id,projectId,tenantId,10,p.versionId,0,JSON.stringify({reworkCause:'QUALITY',blueprint}),stamp);
    db.prepare("UPDATE gf_prod_projects SET state='GRAYBOX_PENDING',version_id=?,revision=revision+1 WHERE id=?").run(id,projectId);
    return {projectId,proposalId:proposal.id,versionId:id,artifactId:blueprint.artifactId};
  };
  return f;
}

test('a signed resource failure causes one real same-seed repair which adds wins without producing a review verdict',t=>{
  const f=setup(t),observed=f.issue(route);
  assert.equal(observed.state,'REWORK_RECOMMENDED');
  assert.equal(observed.report.metrics.skillWins,1);
  const proposal=f.propose();
  assert.equal(proposal.status,'READY_FOR_NEW_REVIEW');
  assert.deepEqual(proposal.blueprint,{...route,rules:{...route.rules,startEnergy:6}});
  assert.equal(proposal.newSourceDigest,digest(proposal.blueprint));
  assert.deepEqual(proposal.seeds,[1,2,3]);
  assert.equal(proposal.preflight.runMatrixCount,1);
  assert.equal(proposal.preflight.newSkillWins.length,2);
  assert.equal(proposal.preflight.independentBrowserRetestRequired,true);
  assert.ok(proposal.unresolvedUntilNewCapture.includes('LOW_SKILL_DELTA'));
  assert.equal(f.currentProject().state,'QUALITY_PENDING');
  assert.deepEqual(f.propose(),proposal);
  assert.throws(()=>f.tx(c=>validateRepairProposal(c,{projectId,proposalId:proposal.id,revision:f.currentProject().revision})),error('REPAIR_NOT_AUTHORIZED'));
  f.authorize({runId:'different-capture'});
  assert.throws(()=>f.tx(c=>validateRepairProposal(c,{projectId,proposalId:proposal.id,revision:f.currentProject().revision})),error('REPAIR_NOT_AUTHORIZED'));
  f.authorize();
  const active=f.currentProject();
  assert.deepEqual(f.tx(c=>validateRepairProposal(c,{projectId,proposalId:proposal.id,revision:active.revision,versionId:active.versionId})),proposal);
  const child=f.openChild(proposal), linked=f.tx(c=>linkRepairVersion(c,child));
  assert.notEqual(linked.buildSha256,active.buildSha256);
  assert.deepEqual(linked.seeds,[1,2,3]);
  assert.deepEqual(f.tx(c=>linkRepairVersion(c,child)),linked);
  assert.deepEqual(lookupRepairSeeds(f.db,{tenantId,ownerEpoch,projectId,versionId:child.versionId}),[1,2,3]);
  assert.throws(()=>f.db.exec('DELETE FROM gf_repair_proposals'),/immutable/);
});

test('crate repair adds exactly two turns while retaining layout and target',t=>{
  const f=setup(t);f.issue(crate);
  const result=f.propose();
  assert.equal(result.status,'READY_FOR_NEW_REVIEW');
  assert.deepEqual(result.blueprint,{...crate,rules:{...crate.rules,moveLimit:10}});
  assert.equal(result.preflight.newSkillWins.length,3);
  assert.equal(result.preflight.nonRegression,true);
});

test('unsupported findings and unhelpful resource changes never produce an alternate candidate',t=>{
  const f=setup(t);
  const unsupported=f.issue(blueprintExamples['route-choice'],{seeds:[197,198,199]});
  assert.deepEqual(unsupported.report.failureCodes,['LOW_SKILL_DELTA']);
  const manual=f.propose();
  assert.equal(manual.status,'MANUAL_REVIEW_REQUIRED');assert.equal(manual.blueprint,null);
  assert.equal(manual.preflight,null);
  f.issue({...route,rules:{...route.rules,target:8}},{seeds:[197,198,199]});
  const noWin=f.propose();
  assert.equal(noWin.status,'NO_IMPROVEMENT');assert.equal(noWin.preflight.runMatrixCount,1);assert.equal(noWin.blueprint,null);
  f.issue(route,{seeds:[197,198,199]});
  assert.throws(()=>f.propose(),error('REPAIR_LIMIT'));
});

test('collector outages, unsigned evidence, wrong artifact authority and new seeds cannot enter automatic repair',t=>{
  const f=setup(t); const failed=f.issue(route,{kind:'INFRA_FAILURE'});
  assert.equal(failed.state,'RETRY_INFRA');assert.throws(()=>f.propose(),error('REPAIR_NO_VERIFIED_FAILURE'));
  f.issue(route);f.keyValid=false;
  assert.throws(()=>f.propose(),error('REPAIR_EVIDENCE_UNVERIFIED'));
  f.keyValid=true;f.sourceValid=false;
  assert.throws(()=>f.propose(),error('REPAIR_SOURCE_UNVERIFIED'));
  f.sourceValid=true;assert.equal(f.propose().attempt,1);
  f.issue(route,{seeds:[2,3,4]});
  assert.throws(()=>f.propose(),error('REPAIR_SEEDS_CHANGED'));
  assert.throws(()=>f.propose(f.current,{...owner,tenantId:'unrelated-studio'}),error('NOT_FOUND'));
});

test('runtime or replay defects stay outside parameter repair',t=>{
  const f=setup(t);
  f.issue(route,{alter:matrix=>{matrix[0].pageErrors=['synthetic fixture: real adapter would record first page error'];}});
  const result=f.propose();
  assert.equal(result.status,'MANUAL_REVIEW_REQUIRED');assert.ok(result.unresolvedUntilNewCapture.includes('RUNTIME_ERROR'));
  assert.equal(result.blueprint,null);
});

test('signed audio defects are kept unresolved and an audio-only gate failure has no mechanical transform',t=>{
  const f=setup(t);
  const prior=f.issue(route,{audioRequired:true});
  assert.ok(prior.report.failureCodes.includes('AUDIO_REWARD_MISSING'));
  const candidate=f.propose();assert.equal(candidate.status,'READY_FOR_NEW_REVIEW');
  assert.equal(candidate.capture.audioRequired,true);
  assert.ok(candidate.unresolvedUntilNewCapture.includes('AUDIO_REWARD_MISSING'));
  f.issue(blueprintExamples['route-choice'],{audioRequired:true});
  const manual=f.propose();assert.equal(manual.status,'MANUAL_REVIEW_REQUIRED');assert.equal(manual.blueprint,null);
});
