import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {install,handle,poolBinding,canonical,verifyFrameReceipt,LEASE_MS} from './index.mjs';
import {createOidcVerifier} from './identity.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const fatal=(code,message,status)=>{throw Object.assign(Error(message),{code,status});};
const sig=(domain,x,key)=>sign(null,Buffer.from(domain+'\n'+canonical(x)),key).toString('base64url');
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());install(db);
  const ops=generateKeyPairSync('ed25519'),node=generateKeyPairSync('ed25519');
  const pool={id:'isolated-test',runtime:'FIRECRACKER',dedicated:true,attestationSha256:sha('test attestation'),
    imageDigest:sha('test reviewed image'),validUntil:1_000_000,tenants:['studio'],kinds:['H5_BUILD'],capacity:1,workers:['node'],
    publicKey:node.publicKey.export({type:'spki',format:'pem'})};
  pool.attestationSignature=sig('game-factory-pool-attestation-v1',poolBinding(pool),ops.privateKey);
  const p={id:'p',tenantId:'studio',versionId:'v',ownerEpoch:1,buildSha256:sha('registered')};
  const ctx={db,actor:{tenantId:'studio',userId:'owner',role:'owner'},now:40,fail:fatal,pools:[pool],isolationEnabled:true,
    isolationAttestationKey:ops.publicKey,resolveProject:()=>p,resolveIsolatedInput:()=>({approved:true,artifactRef:'registered-artifact',sourceSha256:sha('source')})};
  const worker={...ctx,actor:{tenantId:'studio',userId:'node',role:'worker'}};
  const request={projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,kind:'H5_BUILD',poolId:pool.id,reference:'replica-1'};
  const issue={poolId:pool.id,kind:'H5_BUILD'};
  return {ctx,worker,request,issue,p,pool,node};
}
test('unattested or stale scope cannot start work; signed completion fences job and input',t=>{
  const {ctx,worker,request,issue,p,pool,node}=fixture(t);
  assert.throws(()=>handle({...ctx,isolationEnabled:false},'isolation.enqueue',request),{code:'ISOLATION_POOL_UNAVAILABLE'});
  assert.throws(()=>handle({...ctx,pools:[{...pool,capacity:2}]},'isolation.enqueue',request),{code:'ISOLATION_POOL_UNAVAILABLE'});
  const created=handle(ctx,'isolation.enqueue',request);
  const claimed=handle(worker,'isolation.claim',issue);
  assert.equal(claimed.job.id,created.job.id);
  assert.equal(claimed.input.tenantId,'studio');
  assert.ok(!JSON.stringify(handle(ctx,'isolation.list',{})).includes(claimed.leaseToken));
  assert.equal(handle(worker,'isolation.claim',issue).job,null);
  const proof={jobId:claimed.job.id,generation:claimed.job.generation,inputSha256:claimed.job.inputSha256,
    artifactSha256:sha('scoped bytes'),attestationSha256:pool.attestationSha256,imageDigest:pool.imageDigest,
    vmId:'test-vm',result:'VERIFIED',stdoutSha256:sha('logs'),finishedAt:ctx.now};
  const b={jobId:proof.jobId,generation:proof.generation,leaseToken:claimed.leaseToken,receipt:proof,signature:sig('game-factory-isolation-v1',proof,node.privateKey)};
  assert.throws(()=>handle(worker,'isolation.complete',{...b,receipt:{...proof,artifactSha256:sha('substitution')}}),{code:'ISOLATION_RECEIPT_UNVERIFIED'});
  p.ownerEpoch+=1;
  assert.throws(()=>handle(worker,'isolation.complete',b),{code:'ISOLATION_AUTHORITY_CHANGED'});
  p.ownerEpoch-=1;
  assert.equal(handle(worker,'isolation.complete',b).job.state,'VERIFIED');
  assert.throws(()=>handle(worker,'isolation.complete',b),{code:'ISOLATION_LEASE_STALE'});
});
test('expired private leases requeue at most three times; stale generation cannot report',t=>{
  const {ctx,worker,request,issue}=fixture(t);handle(ctx,'isolation.enqueue',request);
  let previous;
  for(let i=0;i<3;i++){
    const now=worker.now+i*LEASE_MS;
    const live=handle({...worker,now},'isolation.claim',issue);
    assert.equal(live.job.generation,i+1);
    if(previous)assert.throws(()=>handle({...worker,now},'isolation.renew',{jobId:previous.job.id,generation:previous.job.generation,leaseToken:previous.leaseToken}),{code:'ISOLATION_LEASE_STALE'});
    previous=live;
  }
  assert.equal(handle({...worker,now:worker.now+3*LEASE_MS},'isolation.claim',issue).job,null);
  assert.equal(handle(ctx,'isolation.list',{}).jobs[0].state,'INFRA_EXHAUSTED');
});
test('frame responder binds bytes to exact typed request, dedicated pool and signature',t=>{
  const p=fixture(t),request={requestSha256:sha('req'),sessionId:'session',poolId:p.pool.id,attestationSha256:p.pool.attestationSha256};
  const bytes=Buffer.from('test fixture frame');
  const manifest={...request,status:'VERIFIED',sha256:sha(bytes)};
  const response={manifest,base64:bytes.toString('base64'),signature:sig('game-factory-isolated-frame-v1',manifest,p.node.privateKey)};
  assert.deepEqual(verifyFrameReceipt(request,response,p.node.publicKey).bytes,bytes);
  assert.equal(verifyFrameReceipt({...request,sessionId:'other'},response,p.node.publicKey),null);
  assert.equal(verifyFrameReceipt(request,{...response,base64:Buffer.from('other').toString('base64')},p.node.publicKey),null);
});
test('OIDC accepts only server-bound membership and pinned audience within expiry',()=>{
  const k=generateKeyPairSync('ed25519'),issuer='https://identity.example.org';
  const auth=createOidcVerifier({issuers:[{issuer,audience:'factory',keys:[{kid:'trusted',alg:'EdDSA',publicKey:k.publicKey.export({type:'spki',format:'pem'})}],
    members:[{sub:'person',tenantId:'studio',userId:'staff',role:'reviewer'}]}]},{clock:()=>1000});
  const base={sub:'person',iss:issuer,aud:'factory',iat:900,exp:1200,tenantId:'attacker',role:'owner'};
  function make(c=base,head={alg:'EdDSA',kid:'trusted'}){
    const payload=[head,c].map(o=>Buffer.from(JSON.stringify(o)).toString('base64url')).join('.');
    return 'Bearer '+payload+'.'+sign(null,Buffer.from(payload),k.privateKey).toString('base64url');
  }
  assert.deepEqual(auth(make()),{tenantId:'studio',userId:'staff',role:'reviewer'});
  for(const c of [{...base,aud:'other'},{...base,exp:1000},{...base,sub:'unknown'},{...base,iss:'https://elsewhere.example.org'}])assert.equal(auth(make(c)),null);
  assert.equal(auth(make(base,{alg:'none',kid:'trusted'})),null);
});
