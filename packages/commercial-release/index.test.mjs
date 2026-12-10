import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {install,handle,isReleaseAllowed} from './index.mjs';

const goodSha='a'.repeat(64);
const original={projectId:'release-project',versionId:'game-v1',buildSha256:goodSha};
const identity=(role,userId,tenantId='tenant-a')=>({role,userId,tenantId});
const operator=identity('operator','release-proposer');
const reviewer=identity('reviewer','reviewer-1');
const owner=identity('owner','owner-1');
const recorder=identity('operator','evidence-recorder');
const other=identity('owner','tenant-b-owner','tenant-b');
const audit=identity('auditor','audit-user','central-oversight');
const fail=(code,message,status)=>{throw Object.assign(new Error(message),{code,status});};
const has=code=>error=>error?.code===code;
const target='douyin:authorized-app';
const options={...original,scope:'DOUYIN',destination:target};

function setup(t){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  install(db);
  t.after(()=>db.close());
  const start=1_700_000_000_000;
  let now=start;
  const p={
    id:original.projectId,versionId:original.versionId,buildSha256:original.buildSha256,tenantId:'tenant-a',
    ownerEpoch:1,qualityStatus:'PASS',qualityTotal:88,qualityId:'q-1',approvalId:'sign-off-1',rulesetId:'proof-v1',
    state:'APPROVED_SELF',decision:'SELF_USE',coderId:'developer-1',
  };
  const fixtures=new Map();
  const destinations=new Set([target]);
  const release={
    enabled:true,
    verifyEvidence(input){
      const source=fixtures.get(input.reference);
      if(!source?.valid||Object.keys(input).some(k=>input[k]!==source[k]))return null;
      return source;
    },
    allowScope(input){return input.scope==='INTERNAL_H5'||destinations.has(input.destination);},
    canAudit(a,_record){return a.userId===audit.userId;},
  };
  function setFixture(input,props={}){
    fixtures.set(input.reference,{
      tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId,
      ...input,verified:true,issuerId:'verified-issuer',authorityRef:'test-authority-receipt',observedAt:start-1000,validUntil:start+10_000,valid:true,...props,
    });
  }
  function context(actor=operator){return {db,actor,now,fail,release,resolveProject:id=>id===p.id?p:null};}
  function run(actor,name,body={}){
    db.exec('BEGIN IMMEDIATE');
    try{const res=handle(context(actor),'release.'+name,body);db.exec('COMMIT');return res;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  function input(kind,dest=target,digest=(kind==='ARTWORK_RIGHTS'?'b':'c').repeat(64)){
    return {...original,kind,destination:dest,reference:'verified-fixture:'+kind+':'+dest,digest};
  }
  function evidence(kind,dest=target,digest,props={}){
    const body=input(kind,dest,digest);
    setFixture(body,props);
    return run(recorder,'recordEvidence',body).evidence;
  }
  function propose(evidenceIds,opts=options,actor=operator){
    return run(actor,'propose',{...opts,evidenceIds}).release;
  }
  function approve(r,who=reviewer){return run(who,'approve',{releaseId:r.id,revision:r.revision,reason:'独立验证完成'}).release;}
  function status(r,who=owner){return run(who,'status',{releaseId:r.id}).release;}
  function permitted(query=options){return isReleaseAllowed(context(),query);}
  function setTime(t){now=t;}
  return {db,p,run,propose,evidence,input,approve,status,permitted,setFixture,fixtures,setTime,start,release,destinations};
}
test('defaults closed, records only exact authoritative references, and validates dates',t=>{
  const f=setup(t),x=f.input('DEVICE_DOUYIN');
  assert.equal(f.permitted(),false);
  f.release.enabled=false;
  assert.throws(()=>f.run(recorder,'recordEvidence',x),has('RELEASE_DISABLED'));
  f.release.enabled=true;
  assert.throws(()=>f.run(recorder,'recordEvidence',x),has('RELEASE_EVIDENCE_UNVERIFIED'));
  f.setFixture(x,{validUntil:f.start});
  assert.throws(()=>f.run(recorder,'recordEvidence',x),has('RELEASE_EVIDENCE_UNVERIFIED'));
  f.setFixture(x);
  assert.throws(()=>f.run(other,'recordEvidence',x),has('NOT_FOUND'));
  assert.throws(()=>f.run(recorder,'recordEvidence',{...x,buildSha256:'d'.repeat(64)}),has('RELEASE_BINDING_MISMATCH'));
  const first=f.run(recorder,'recordEvidence',x).evidence;
  assert.equal(f.run(recorder,'recordEvidence',x).evidence.id,first.id);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_release_evidence').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_release_events').get().n,1);
});
test('scoped records and unique digests cannot substitute for missing or cross-target evidence',t=>{
  const f=setup(t),a=f.evidence('ARTWORK_RIGHTS'),otherDevice=f.evidence('DEVICE_DOUYIN','douyin:different-app'),d=f.evidence('DEVICE_DOUYIN');
  assert.throws(()=>f.propose([a.id]),has('EVIDENCE_INCOMPLETE'));
  assert.throws(()=>f.propose([a.id,a.id]),has('BAD_INPUT'));
  assert.throws(()=>f.propose([a.id,otherDevice.id]),has('EVIDENCE_STALE_OR_UNVERIFIED'));
  f.destinations.clear();
  assert.throws(()=>f.propose([a.id,d.id]),has('SCOPE_NOT_PERMITTED'));
  f.destinations.add(target);
  const sameDigest=f.evidence('DEVICE_DOUYIN','douyin:second-app','b'.repeat(64));
  const secondArt=f.evidence('ARTWORK_RIGHTS','douyin:second-app','b'.repeat(64));
  assert.throws(()=>f.propose([secondArt.id,sameDigest.id],{...options,destination:'douyin:second-app'}),has('EVIDENCE_INCOMPLETE'));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_release_requests').get().n,0);
});
test('two independent approvals are revision-checked; approved authority is target-bound and not inherited',t=>{
  const f=setup(t),a=f.evidence('ARTWORK_RIGHTS'),d=f.evidence('DEVICE_DOUYIN');
  let r=f.propose([a.id,d.id]);
  assert.equal(r.state,'PENDING');
  assert.equal(f.permitted(),false);
  assert.throws(()=>f.propose([a.id,d.id]),has('RELEASE_ALREADY_REQUESTED'));
  assert.throws(()=>f.approve(r,identity('reviewer',operator.userId)),has('RELEASE_REVIEW_NOT_INDEPENDENT'));
  assert.throws(()=>f.approve(r,identity('reviewer',f.p.coderId)),has('RELEASE_REVIEW_NOT_INDEPENDENT'));
  assert.throws(()=>f.approve(r,identity('reviewer',a.issuerId)),has('RELEASE_REVIEW_NOT_INDEPENDENT'));
  assert.throws(()=>f.approve(r,identity('owner',a.recordedBy)),has('RELEASE_REVIEW_NOT_INDEPENDENT'));
  const rev=r;
  r=f.approve(r);
  assert.equal(r.state,'PENDING');assert.equal(r.approvals.length,1);assert.equal(f.permitted(),false);
  assert.throws(()=>f.approve(rev,owner),has('STALE_REVISION'));
  assert.throws(()=>f.approve(r,identity('owner',reviewer.userId)),has('RELEASE_REVIEW_NOT_INDEPENDENT'));
  r=f.approve(r,owner);
  assert.equal(r.state,'APPROVED');assert.equal(r.eligible,true);assert.equal(f.permitted(),true);
  assert.equal(f.permitted({...options,destination:'douyin:other'}),false);
  assert.equal(f.permitted({...options,scope:'MARKETPLACE'}),false);
  assert.throws(()=>f.status(r,other),has('NOT_FOUND'));
  assert.equal(f.status(r,audit).eligible,true);
  f.p.ownerEpoch=2;
  assert.equal(f.permitted(),false);
  assert.ok(f.status(r).reasons.includes('PROJECT_BINDING_CHANGED'));
  f.p.tenantId=other.tenantId;
  assert.throws(()=>f.status(r,owner),has('NOT_FOUND'));
  assert.throws(()=>f.status(r,other),has('NOT_FOUND'));
});
test('expiry, withdrawn evidence, denied destination and build changes close already approved gates immediately',t=>{
  const f=setup(t),a=f.evidence('ARTWORK_RIGHTS'),d=f.evidence('DEVICE_DOUYIN');
  const r=f.approve(f.approve(f.propose([a.id,d.id])),owner);
  assert.equal(f.permitted(),true);
  f.setTime(f.start+10_000);assert.equal(f.permitted(),false);
  f.setTime(f.start);f.destinations.clear();assert.equal(f.permitted(),false);
  f.destinations.add(target);assert.equal(f.permitted(),true);
  f.fixtures.get(d.reference).valid=false;
  assert.equal(f.permitted(),false);assert.ok(f.status(r).reasons.includes('EVIDENCE_STALE_OR_UNVERIFIED'));
  f.fixtures.get(d.reference).valid=true;
  f.p.versionId='game-v2';f.p.buildSha256='d'.repeat(64);assert.equal(f.permitted(),false);
  f.p.versionId=original.versionId;f.p.buildSha256=goodSha;
  assert.equal(f.permitted(),true);
  f.run(owner,'revokeEvidence',{evidenceId:d.id,reason:'来源撤回'});
  assert.equal(f.permitted(),false);
  assert.throws(()=>f.run(recorder,'recordEvidence',f.input('DEVICE_DOUYIN')),has('RELEASE_EVIDENCE_CONFLICT'));
  const r2=f.run(owner,'revoke',{releaseId:r.id,revision:r.revision,reason:'项目负责人撤回'}).release;
  assert.equal(r2.state,'REVOKED');
  assert.ok(f.status(r2).reasons.includes('RELEASE_REVOKED'));
});
test('evidence is not enough to reuse prototype or below-market production approval',t=>{
  const f=setup(t),provider=f.evidence('PROVIDER_SETTLEMENT'),art=f.evidence('ARTWORK_RIGHTS');
  const market={...options,scope:'MARKETPLACE'};
  assert.throws(()=>f.propose([provider.id,art.id],market),has('RELEASE_QUALITY_REQUIRED'));
  f.p.state='APPROVED_LISTING';f.p.decision='LISTING';f.p.qualityTotal=84;
  assert.throws(()=>f.propose([provider.id,art.id],market),has('RELEASE_QUALITY_REQUIRED'));
  f.p.qualityTotal=85;
  const r=f.approve(f.approve(f.propose([provider.id,art.id],market)),owner);
  assert.equal(r.eligible,true);
  assert.equal(f.permitted(market),true);
  assert.equal(f.permitted(options),false);
  f.p.state='APPROVED_PROTOTYPE';assert.equal(f.permitted(market),false);
});
test('internal permission never turns into external permission, and revocation works after global shutdown',t=>{
  const f=setup(t),q={...original,scope:'INTERNAL_H5',destination:'staff-only'};
  const r=f.approve(f.approve(f.propose([],q)),owner);
  assert.equal(f.permitted(q),true);
  f.release.enabled=false;
  assert.equal(f.permitted(q),false);
  assert.equal(f.status(r).state,'APPROVED');
  assert.ok(f.status(r).reasons.includes('RELEASE_DISABLED'));
  assert.equal(f.run(owner,'revoke',{releaseId:r.id,revision:r.revision,reason:'关闭该工作流'}).release.state,'REVOKED');
  f.release.enabled=true;
  assert.equal(f.permitted(q),false);
});
