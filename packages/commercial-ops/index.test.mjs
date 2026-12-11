import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import * as iso from '../commercial-isolation/index.mjs';
import {install as runnerInstall} from '../commercial-runner/index.mjs';
import {install as previewInstall} from '../commercial-buyer-preview/index.mjs';
import {install as marketInstall} from '../commercial-market/index.mjs';
import {install as gatewayInstall} from '../commercial-gateway/index.mjs';
import {installInstitutionBindings} from '../../apps/commercial-server/institution.mjs';
import {installStripeBindings} from '../../apps/commercial-server/stripe.mjs';
import {install,handle} from './index.mjs';
const fail=(code,message,status)=>{throw Object.assign(new Error(message),{code,status});};
const sha=x=>createHash('sha256').update(x).digest('hex');
const enc=x=>JSON.stringify(x);
const snapshot=(ctx,b={})=>handle(ctx,'ops.summary',b);

function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  for(const create of [iso.install,runnerInstall,previewInstall,marketInstall,gatewayInstall,installInstitutionBindings,installStripeBindings,install])create(db);
  const now=1_813_555_123_000;
  const actor={tenantId:'tenant-a',userId:'ops-a',role:'operator'};
  function order(id,seller,buyer,{dispute=false}={}){
    const body=enc({id,dispute:dispute?{reason:'SECRET dispute details',at:now-200}:null});
    db.prepare("INSERT INTO market_listings VALUES (?, ?,?,'LOCKED',1,'{}')").run('listing-'+id,id,seller);
    db.prepare("INSERT INTO market_orders VALUES (?,?,?,?,'HELD',1,?)").run(id,'listing-'+id,seller,buyer,body);
  }
  function payment(id,orderId,{state='PENDING',kind='COLLECT',journal=null,instMode='STAGING',signedObservation=false,
    checked=false,providerId='sanctioned-inst',amountMinor=123456}={}){
    const raw={providerId,currency:'CNY',amountMinor,createdAt:now-250,accountRef:'SECRET source account'};
    db.prepare('INSERT INTO market_instructions VALUES (?,?,?,?,?)').run(id,orderId,kind,state,enc(raw));
    if(journal==='INSTITUTION'){
      db.prepare('INSERT INTO institution_settlement_attempts VALUES(?,?,?,?,?,?)')
        .run(id,providerId,instMode,'SECRET operation '+id,enc(raw),now-100);
      if(signedObservation)db.prepare('INSERT INTO institution_settlement_observations VALUES(?,?,?,?)')
        .run(id,providerId,instMode,'SECRET institution ref '+id);
    }
    if(journal==='STRIPE')db.prepare("INSERT INTO stripe_dispatch_attempts VALUES(?,'TEST',?)").run(id,now-101);
    if(checked){
      db.prepare("INSERT INTO market_receipts VALUES(?,'secret-receipt-' || ?,'SECRET signature',?,?)").run(providerId,id,id,enc(raw));
      db.prepare(`INSERT INTO market_audit (listing_id,order_id,type,actor_id,tenant_id,at_ms,evidence_ref,details_json)
        VALUES (?,?,'PAYMENT_RECEIPT_RECORDED','SECRET actor','institution',?,'SECRET raw proof',?)`)
        .run('listing-'+orderId,orderId,now-25,enc({instructionId:id,kind,result:state,hidden:'SECRET proof contents'}));
    }
  }
  function gateway(id,tenant,state){
    db.prepare(`INSERT INTO comm_gateway_jobs(id,tenant,requester,reference,provider,purpose,classification,credential_id,amount,hold,route_sha,payload,request_sha,state,updated_at)
      VALUES (?,?,'SECRET requester',?,'SECRET gateway provider','CONCEPT','INTERNAL','SECRET credential id',2,'SECRET hold','SECRET route','SECRET prompt','SECRET hash',?,?)`)
      .run(id,tenant,id,state,now-123);
  }
  function preview(id,tenant,state){
    db.prepare(`INSERT INTO buyer_preview_sessions (id,listing_id,version_id,build_sha,owner_epoch,license_sha,tenant_id,user_id,request_id,proof_ref,
      business_day,state,quota,queued_until,wall_until,created_at,pool_id,attestation_sha,pool_expires_at)
      VALUES (?,'listing-for-play','v','SECRET build',1,'SECRET license',?,'SECRET individual',?,'SECRET buyer proof',
      '2027-06-21',?,'REFUNDED',?,?,?,?,'SECRET buyer attestation',?)`)
      .run(id,tenant,id,state,now-100,now+3000,now-240,state==='DRAINING'||state==='RUNNING'?'pool-a':null,now+3000);
    db.prepare(`INSERT INTO buyer_preview_audit(listing_id,session_id,version_id,tenant_id,user_id,event,at,detail)
      VALUES ('listing-for-play',?,'v',?,'SECRET individual','QUOTA_REFUNDED',?,'SECRET proof')`).run(id,tenant,now-99);
  }
  return {ctx:{db,actor,now,fail,market:{enabled:false}},db,now,order,payment,gateway,preview};
}

test('returns only real tenant rows and portable non-sensitive evidence projections; does not alter state',t=>{
  const {ctx,db,now,order,payment,gateway,preview}=fixture(t);
  order('mine','tenant-a','counterparty',{dispute:true});order('other','tenant-b','tenant-c',{dispute:true});
  payment('a-unconfirmed','mine',{journal:'INSTITUTION'});
  payment('a-stripe','mine',{kind:'SELLER',journal:'STRIPE'});
  payment('a-unknown','mine',{kind:'PLATFORM',state:'UNKNOWN',journal:'INSTITUTION',checked:true,signedObservation:true});
  payment('a-settled','mine',{kind:'REFUND',state:'SUCCEEDED',journal:'INSTITUTION',checked:true,signedObservation:true});
  payment('a-unattempted','mine',{kind:'WARRANTY_HOLD'});
  payment('b-private','other',{state:'UNKNOWN',journal:'INSTITUTION',checked:true});
  gateway('own-dispatched','tenant-a','DISPATCHED');gateway('own-reconcile','tenant-a','RECONCILE');gateway('other-task','tenant-b','RECONCILE');
  preview('own-draining','tenant-a','DRAINING');preview('other-draining','tenant-b','DRAINING');
  const before=db.prepare('SELECT total_changes() n').get().n;
  const result=snapshot(ctx);
  assert.equal(result.scope,'TENANT');
  assert.equal(result.reconciliation.marketEnabled,false);
  assert.equal(result.reconciliation.activeCount,4);
  assert.equal(result.reconciliation.finalCount,1);
  const get=id=>result.reconciliation.active.find(x=>x.id===id);
  assert.equal(get('a-unattempted').status,'PENDING_NO_JOURNAL');
  assert.equal(get('a-stripe').status,'OUTCOME_UNCONFIRMED');
  assert.equal(get('a-stripe').journalMode,'TEST');
  assert.equal(get('a-unconfirmed').status,'OUTCOME_UNCONFIRMED');
  assert.equal(get('a-unknown').status,'RECONCILE_REQUIRED');
  assert.equal(get('a-unknown').amountMinor,123456);
  assert.equal(get('a-unknown').receiptCount,1);
  assert.equal(get('a-unknown').lastReceiptAt,now-25);
  assert.equal(get('a-unknown').signedInstitutionObservation,true);
  assert.equal(result.reconciliation.recentFinal[0].status,'RECEIPT_ACCEPTED');
  assert.deepEqual(result.reconciliation.gateway.map(x=>x.status),['DISPATCH_RECORDED','RECONCILE_REQUIRED']);
  assert.deepEqual(result.exceptions.rows.map(x=>x.code),['CLEANUP_UNCONFIRMED','DISPUTED']);
  assert.equal(result.isolation.liveHealthVerified,false);
  assert.equal(result.isolation.poolCount,0);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
  assert.doesNotMatch(enc(result),/SECRET|secret-receipt|b-private|other-task|other-draining|counterparty|tenant-b|tenant-c/);
  for(const role of ['owner','operator','auditor'])assert.equal(snapshot({...ctx,actor:{...ctx.actor,role}}).scope,'TENANT');
  for(const role of ['buyer','reviewer','worker','provider','admin'])assert.throws(()=>snapshot({...ctx,actor:{...ctx.actor,role}}),{code:'FORBIDDEN'});
  for(const b of [{tenantId:'tenant-b'},{orderId:'other'},{limit:101},{limit:0},{limit:'20'},null,[]])
    assert.throws(()=>snapshot(ctx,b),{code:'BAD_INPUT'});
});

test('exact institutional grant is necessary and excludes other institutes, modes, orders and tenants',t=>{
  const {ctx,order,payment}=fixture(t);
  order('eligible','seller-x','buyer-x',{dispute:true});order('unapproved','seller-y','buyer-y',{dispute:true});
  order('mismatch','seller-z','buyer-z',{dispute:true});
  payment('selected','eligible',{state:'UNKNOWN',journal:'INSTITUTION',checked:true});
  payment('other-provider','eligible',{kind:'REFUND',state:'PENDING',journal:'INSTITUTION',providerId:'different'});
  payment('other-mode','eligible',{kind:'PLATFORM',state:'PENDING',journal:'INSTITUTION',instMode:'PRODUCTION'});
  payment('previous-stripe','eligible',{kind:'SELLER',journal:'STRIPE'});
  payment('unrelated','unapproved',{state:'UNKNOWN',journal:'INSTITUTION',checked:true});
  payment('no-compatible-provider','mismatch',{state:'UNKNOWN',journal:'INSTITUTION',providerId:'wrong'});
  const actor={tenantId:'institution-tenant',userId:'institution-ops',role:'auditor'};
  const institutionOps={tenantId:actor.tenantId,providerId:'sanctioned-inst',mode:'STAGING',orderIds:['eligible','unapproved','mismatch','eligible']};
  const authorizeInstitutionOps=({actor:a,orderId,sellerTenantId,buyerTenantId})=>
    a.userId===actor.userId&&((orderId==='eligible'&&sellerTenantId==='seller-x'&&buyerTenantId==='buyer-x')||orderId==='mismatch');
  const c={...ctx,actor,institutionOps,authorizeInstitutionOps};
  const output=snapshot(c);
  assert.equal(output.scope,'TENANT_AND_APPROVED_INSTITUTION_ORDERS');
  assert.equal(output.reconciliation.institutionConfigured,true);
  assert.deepEqual(output.reconciliation.active.map(x=>x.id),['selected']);
  assert.deepEqual(output.exceptions.rows.map(x=>x.id),['eligible']);
  for(const variant of [
    {...c,institutionOps:{...institutionOps,tenantId:'wrong'}},
    {...c,actor:{...actor,role:'owner'}},
    {...c,actor:{...actor,userId:'not-authorized'}},
    {...c,authorizeInstitutionOps:null},
    {...c,institutionOps:{...institutionOps,orderIds:undefined}}
  ]){
    assert.equal(snapshot(variant).scope,'TENANT');
    assert.equal(snapshot(variant).reconciliation.activeCount,0);
  }
  assert.throws(()=>snapshot({...c,actor:{...actor,role:'provider'}}),{code:'FORBIDDEN'});
});

test('distinguishes real signed policy and historical receipt from current service liveness; locates expired lease without mutating it',t=>{
  const {ctx,db,now}=fixture(t);
  const authority=generateKeyPairSync('ed25519'), workerKeys=generateKeyPairSync('ed25519');
  const sig=(domain,body,k)=>sign(null,Buffer.from(domain+'\n'+iso.canonical(body)),k).toString('base64url');
  const makePool=(id,validUntil,tenants=['tenant-a'])=>{
    const p={id,validUntil,tenants,kinds:['H5_BUILD'],dedicated:true,runtime:'FIRECRACKER',capacity:2,
      attestationSha256:sha('SECRET attestation'),imageDigest:sha('SECRET image'),workers:['SECRET-worker'],
      publicKey:workerKeys.publicKey.export({type:'spki',format:'pem'})};
    return {...p,attestationSignature:sig('game-factory-pool-attestation-v1',iso.poolBinding(p),authority.privateKey)};
  };
  const p=makePool('actual-pool',now+iso.LEASE_MS*2);p.workers=['worker-a'];
  p.attestationSignature=sig('game-factory-pool-attestation-v1',iso.poolBinding(p),authority.privateKey);
  const runAt=now-iso.LEASE_MS-10;
  const project={id:'p',versionId:'v',tenantId:ctx.actor.tenantId,ownerEpoch:1,buildSha256:sha('trusted')};
  const ops={...ctx,now:runAt,pools:[p,makePool('expired-pool',now-10),makePool('private-pool',now+3000,['tenant-b']),
    {...makePool('untrusted-pool',now+3000),attestationSignature:null}],isolationEnabled:true,
    isolationAttestationKey:authority.publicKey,resolveProject:()=>project,resolveIsolatedInput:()=>({approved:true,sourceSha256:sha('source'),artifactRef:'test-asset'})};
  const work={...ops,actor:{tenantId:'tenant-a',userId:'worker-a',role:'worker'}};
  const req={projectId:project.id,versionId:project.versionId,buildSha256:project.buildSha256,kind:'H5_BUILD',poolId:p.id,reference:'first'};
  iso.handle(ops,'isolation.enqueue',req);
  const lease=iso.handle(work,'isolation.claim',{poolId:p.id,kind:'H5_BUILD'});
  const receipt={jobId:lease.job.id,generation:lease.job.generation,inputSha256:lease.job.inputSha256,artifactSha256:sha('artifact'),
    attestationSha256:p.attestationSha256,imageDigest:p.imageDigest,vmId:'private-vm',result:'VERIFIED',stdoutSha256:sha('logs'),finishedAt:runAt};
  iso.handle(work,'isolation.complete',{jobId:lease.job.id,generation:lease.job.generation,leaseToken:lease.leaseToken,receipt,
    signature:sig('game-factory-isolation-v1',receipt,workerKeys.privateKey)});
  iso.handle(ops,'isolation.enqueue',{...req,reference:'second'});
  const another=iso.handle(work,'isolation.claim',{poolId:p.id,kind:'H5_BUILD'});
  db.prepare("INSERT INTO commercial_runner_nodes VALUES('tenant-a','internal-node','private-worker',1,1,?)").run(runAt);
  const output=snapshot({...ops,now});
  const lookup=id=>output.isolation.pools.find(x=>x.poolId===id);
  assert.equal(output.isolation.liveHealthVerified,false);
  assert.equal(output.isolation.poolCount,3);
  assert.equal(lookup('actual-pool').policy,'ATTESTED_POLICY');
  assert.equal(lookup('actual-pool').latestTenantSignedReceiptAt,runAt);
  assert.equal(lookup('actual-pool').tenantActiveLeases,0);
  assert.equal(lookup('expired-pool').policy,'ATTESTATION_EXPIRED');
  assert.equal(lookup('untrusted-pool').policy,'UNVERIFIED_POLICY');
  assert.deepEqual(output.isolation.runners.map(x=>[x.id,x.status]),[['internal-node','REGISTERED']]);
  const seen=output.isolation.jobs.find(x=>x.id===another.job.id);
  assert.equal(seen.status,'LEASE_EXPIRED');assert.equal(seen.auditEvent,'LEASED');
  assert.equal(output.exceptions.rows[0].id,another.job.id);
  assert.equal(db.prepare('SELECT state FROM iso_jobs WHERE id=?').get(another.job.id).state,'LEASED');
  assert.doesNotMatch(enc(output),/PRIVATE|private-pool|private-vm|secret|worker-a|attestationSignature|imageDigest|publicKey|token_hash/i);
  assert.ok(!enc(output).includes(lease.leaseToken));assert.ok(!enc(output).includes(another.leaseToken));
  const duplicate=snapshot({...ops,now,pools:[null,p,{...p,runtime:'KATA'}]});
  assert.equal(duplicate.isolation.pools[0].policy,'UNVERIFIED_POLICY');
  const disabled=snapshot({...ops,now,isolationEnabled:false});
  assert.ok(disabled.isolation.pools.every(x=>x.policy==='DISABLED'));
});

test('bounded outputs report counts that match current filtered ledger, not sample length',t=>{
  const {ctx,gateway}=fixture(t);
  for(let i=0;i<20;i++){gateway('g-a-'+i,'tenant-a','RECONCILE');gateway('g-b-'+i,'tenant-b','RECONCILE');}
  const out=snapshot(ctx,{limit:10});
  assert.equal(out.limit,10);
  assert.equal(out.reconciliation.gatewayCount,20);
  assert.equal(out.reconciliation.gateway.length,10);
});
