import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {install,handle,resolveArtManifest} from './index.mjs';
import {install as gateway} from '../commercial-gateway/index.mjs';
import {inspectPng,pngCRC} from './png.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const signature=Buffer.from([137,80,78,71,13,10,26,10]);
function chunk(type,data){
  const body=Buffer.concat([Buffer.from(type),data]),length=Buffer.alloc(4),crc=Buffer.alloc(4);
  length.writeUInt32BE(data.length);crc.writeUInt32BE(pngCRC(body));
  return Buffer.concat([length,body,crc]);
}
function png(pixel=150,{width=1,extra=[],input}={}){
  const ih=Buffer.alloc(13);ih.writeUInt32BE(width);ih.writeUInt32BE(1,4);ih[8]=8;ih[9]=6;
  return Buffer.concat([signature,chunk('IHDR',ih),...extra,chunk('IDAT',deflateSync(input??Buffer.from([0,pixel,40,1,255]))),chunk('IEND',Buffer.alloc(0))]);
}
const identity=(role,userId,tenantId='art-studio')=>({role,userId,tenantId});
const operator=identity('operator','art-editor'),owner=identity('owner','producer'),reviewer=identity('reviewer','independent-reviewer');
const outsider=identity('owner','another-operator','unknown-tenant');
const buildSha256='a'.repeat(64);
const rest={projectId:'playable-game',versionId:'version-1',buildSha256};
const has=code=>e=>e?.code===code;

function rig(t){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;');
  install(db);gateway(db);
  t.after(()=>db.close());
  let now=1_700_000_000_000;
  const p={
    id:rest.projectId,tenantId:'art-studio',ownerEpoch:1,versionId:rest.versionId,buildSha256,rulesetId:'rule-1',
    qualityId:'quality-1',approvalId:'approval-1',qualityStatus:'PASS',qualityTotal:92,state:'APPROVED_SELF',
    decision:'SELF_USE',coderId:'engine-builder',
  };
  const proofs=new Map();
  function context(actor=operator){
    return {db,actor,now,resolveProject:i=>i===p.id?p:null,
      fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});},
      verifyArtRights(input){
        const proof=proofs.get(input.rightsRef);
        return proof&&Object.keys(input).every(k=>input[k]===proof[k])?proof:null;
      }};
  }
  function run(actor,name,extra={}){
    db.exec('BEGIN IMMEDIATE');
    try{
      const out=handle(context(actor),'art.'+name,{...rest,...extra});
      db.exec('COMMIT');return out;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  function input(bytes=png(),purpose='ART_ANCHOR',n=1,anchorId=null){
    return {purpose,rightsRef:'reference-'+n,filename:'art-'+n+'.png',sha256:hash(bytes),base64:bytes.toString('base64'),anchorId};
  }
  function proof(x,options={}){
    const {purpose,rightsRef,filename,sha256,anchorId}=x;
    const r={...rest,tenantId:p.tenantId,ownerEpoch:p.ownerEpoch,rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId,
      purpose,rightsRef,filename,sha256,anchorId,verified:true,commercialUse:true,distribution:true,derivatives:true,
      licenseId:'license-'+rightsRef,issuerId:'rights-issuer',holderId:'rights-holder',evidenceSha256:'e'.repeat(64),
      validUntil:now+60_000,requiresAttribution:true,attribution:'Authorized author attribution',...options};
    proofs.set(x.rightsRef,r);
    return r;
  }
  function review(a,who=reviewer,decision='APPROVE'){
    return run(who,'review',{assetId:a.id,revision:a.revision,decision,reason:'权限与视觉复核'}).asset;
  }
  function approve(x){return review(review(x),owner);}
  function create(purpose='ART_ANCHOR',n=1,anchorId=null){
    const x=input(png(n*25),purpose,n,anchorId);proof(x);
    return run(operator,'register',x).asset;
  }
  function addJob(x,{tenantId=p.tenantId,purpose=x.purpose,state='SUCCEEDED',jobId='trusted-art-job',resultSha,ownerEpoch=p.ownerEpoch}={}){
    const result=JSON.stringify({asset:{...rest,ownerEpoch,filename:x.filename,sha256:x.sha256,base64:x.base64}});
    db.prepare(`INSERT INTO comm_gateway_jobs(id,tenant,requester,reference,provider,purpose,classification,credential_id,
      amount,hold,route_sha,payload,request_sha,state,approver,approved_at,updated_at,result_sha,result) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(jobId,tenantId,'job-requester',jobId,'test-provider',purpose,'INTERNAL','test-credential',1,'test-billing-hold',
        'e'.repeat(64),'{}',hash('{}'),state,'test-approver',now-1000,now,resultSha??hash(result),result);
    const {base64,...registered}=x;return {...registered,gatewayJobId:jobId};
  }
  return {p,db,run,proof,input,review,approve,create,addJob,context,proofs,expire(){now+=60_001;}};
}

test('PNG decoder bounds dimensions, rejects noncanonical payloads and checks pixels, chunks and CRC',()=>{
  assert.deepEqual(inspectPng(png()),{width:1,height:1,depth:8,colorType:6,byteLength:png().length});
  assert.throws(()=>inspectPng(png(1,{width:2049})));
  assert.throws(()=>inspectPng(png(1,{input:Buffer.alloc(1024)})));
  assert.throws(()=>inspectPng(png(1,{input:Buffer.from([6,1,1,1,255])})));
  assert.throws(()=>inspectPng(png(1,{extra:[chunk('tEXt',Buffer.from('Comment\0irrelevant data'))]})));
  const broken=png();broken[broken.length-1]^=1;
  assert.throws(()=>inspectPng(broken));
  assert.throws(()=>inspectPng(Buffer.concat([png(),Buffer.from('trailing bytes')])));
});
test('file registration requires approved version, exact digest and matching rights; evidence is never deduced from the PNG',t=>{
  const f=rig(t),x=f.input();
  assert.throws(()=>f.run(operator,'register',x),has('ART_RIGHTS_UNVERIFIED'));
  f.proof(x);
  assert.throws(()=>f.run(outsider,'register',x),has('NOT_FOUND'));
  assert.throws(()=>f.run(operator,'register',{...x,versionId:'old-version'}),has('ART_BUILD_BINDING_MISMATCH'));
  assert.throws(()=>f.run(operator,'register',{...x,sha256:'d'.repeat(64)}),has('ART_HASH_MISMATCH'));
  f.p.state='WAITING_PLAYTEST';
  assert.throws(()=>f.run(operator,'register',x),has('ART_BUILD_NOT_APPROVED'));
  f.p.state='APPROVED_SELF';
  const a=f.run(operator,'register',x).asset;
  assert.equal(a.width,1);
  assert.equal(a.rights.requiresAttribution,true);
  assert.equal(a.source.kind,'UPLOAD');
  assert.equal(f.run(operator,'register',x).asset.id,a.id);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_art_assets').get().n,1);
  assert.throws(()=>f.db.prepare('UPDATE gf_art_assets SET sha=?').run('e'.repeat(64)),/immutable/u);
  assert.ok(!Object.hasOwn(f.run(operator,'list').assets[0],'base64'));
});
test('only a completed exact product and purpose gateway result is accepted; success does not imply rights',t=>{
  const f=rig(t),x=f.input(),good=f.addJob(x);
  assert.throws(()=>f.run(operator,'register',good),has('ART_RIGHTS_UNVERIFIED'));
  f.proof(x);
  const misbound=[
    f.addJob(x,{jobId:'pending',state:'APPROVED'}),
    f.addJob(x,{jobId:'wrong-purpose',purpose:'CONCEPT'}),
    f.addJob(x,{jobId:'wrong-tenant',tenantId:'another-tenant'}),
    f.addJob(x,{jobId:'wrong-epoch',ownerEpoch:8}),
    f.addJob(x,{jobId:'changed-result',resultSha:'e'.repeat(64)}),
  ];
  for(const y of misbound)assert.throws(()=>f.run(operator,'register',y),has('ART_GATEWAY_RESULT_UNVERIFIED'));
  const a=f.run(operator,'register',good).asset;
  assert.equal(a.source.kind,'GATEWAY');assert.equal(a.source.provider,'test-provider');assert.equal(a.source.jobId,good.gatewayJobId);
});
test('independent two-role reviews, version-bound anchor and immutable license/hash manifest',t=>{
  const f=rig(t),a=f.create(),y=f.input(png(25),'ART_VARIANT',2,a.id);
  f.proof(y);
  assert.throws(()=>f.run(operator,'register',y),has('ART_ANCHOR_NOT_APPROVED'));
  assert.throws(()=>f.review(a,identity('reviewer',operator.userId)),has('ART_REVIEW_NOT_INDEPENDENT'));
  assert.throws(()=>f.review(a,identity('reviewer','rights-issuer')),has('ART_REVIEW_NOT_INDEPENDENT'));
  assert.throws(()=>f.review(a,identity('owner',f.p.coderId)),has('ART_REVIEW_NOT_INDEPENDENT'));
  const half=f.review(a);
  assert.equal(half.state,'PENDING');
  assert.throws(()=>f.review(a,owner),has('STALE_REVISION'));
  assert.throws(()=>f.review(half,identity('owner',reviewer.userId)),has('ART_REVIEW_NOT_INDEPENDENT'));
  const ready=f.review(half,owner);
  assert.equal(ready.state,'APPROVED');
  const v=f.approve(f.create('ART_VARIANT',2,a.id));
  assert.throws(()=>f.run(owner,'manifest',{assetIds:[v.id]}),has('ART_MANIFEST_EVIDENCE_REQUIRED'));
  const sealed=f.run(owner,'manifest',{assetIds:[a.id,v.id]}).manifest;
  assert.deepEqual(f.run(owner,'manifest',{assetIds:[v.id,a.id]}).manifest,sealed);
  assert.equal(resolveArtManifest(f.context(),rest).manifestSha256,sealed.manifestSha256);
  assert.equal(sealed.document.items.length,2);
  assert.ok(sealed.document.items.every(it=>it.sha256&&it.rights.licenseId&&it.reviews.length===2));
  assert.throws(()=>f.run(owner,'manifest',{assetIds:[a.id]}),has('ART_MANIFEST_FROZEN'));
  assert.throws(()=>f.create('ART_VARIANT',3,a.id),has('ART_MANIFEST_FROZEN'));
  f.p.ownerEpoch=2;
  assert.equal(resolveArtManifest(f.context(),rest),null);
});
test('revoked or expired authoritative rights stop manifest eligibility without erasing sealed history',t=>{
  const f=rig(t),a=f.approve(f.create()),sealed=f.run(owner,'manifest',{assetIds:[a.id]}).manifest;
  assert.equal(f.run(owner,'list').manifest.eligible,true);
  const proof=f.proofs.get(a.rightsRef);proof.verified=false;
  assert.equal(resolveArtManifest(f.context(),rest),null);
  assert.equal(f.run(owner,'list').manifest.eligible,false);
  proof.verified=true;
  assert.equal(resolveArtManifest(f.context(),rest).manifestSha256,sealed.manifestSha256);
  f.expire();
  assert.equal(resolveArtManifest(f.context(),rest),null);
  assert.equal(f.run(owner,'list').manifest.manifestSha256,sealed.manifestSha256);
});
