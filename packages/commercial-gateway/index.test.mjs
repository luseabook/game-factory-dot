import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {install as billingInstall,handle as billing,hash} from '../commercial-platform/index.mjs';
import {install,handle,processOne} from './index.mjs';

function setup(t){
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());billingInstall(db);install(db);
  const actor={tenantId:'factory',userId:'owner',role:'owner'};
  const ctx={db,actor,now:42,fail:(code,message,status)=>{throw Object.assign(Error(message),{code,status});},creditEnabled:true,
    dispatchEnabled:true,vaultKey:randomBytes(32),allowedProviders:['gateway'],routes:[{provider:'gateway',endpoint:'https://gateway.example.com/generate',purposes:['CONCEPT'],classifications:['INTERNAL'],maxCredits:80}]};
  const d=billing(ctx,'vault.set',{provider:'gateway',name:'fixture',secret:'only-test-secret-value'});
  billing(ctx,'billing.credit',{amount:100,reference:'test-only-credits'});
  function create(){
    return handle({...ctx,actor:{...actor,userId:'operator',role:'operator'}},'gateway.create',
      {provider:'gateway',credentialId:d.id,reference:'ref-one',purpose:'CONCEPT',classification:'INTERNAL',amount:15,prompt:'A locally tested fictional game brief.'}).job;
  }
  return {ctx,create,worker:{...ctx,actor:{...actor,userId:'worker',role:'worker'}}};
}
test('provider receipt settles only approved route, approved data and same idempotent job',async t=>{
  const {ctx,create,worker}=setup(t);const j=create();
  assert.equal(j.state,'AWAITING_APPROVAL');
  let calls=0;
  const transport=async(url,opt)=>{
    calls++;
    assert.equal(url,'https://gateway.example.com/generate');
    assert.equal(opt.redirect,'error');
    assert.equal(opt.headers['Idempotency-Key'],j.id);
    assert.equal(JSON.parse(opt.body).jobId,j.id);
    return new Response(JSON.stringify({jobId:j.id,receiptId:'simulated-http-receipt',status:'SUCCEEDED',output:{title:'Mocked test answer'}}),{headers:{'content-type':'application/json'}});
  };
  assert.equal((await processOne(worker,transport)).job,null);
  assert.equal(calls,0);
  handle(ctx,'gateway.approve',{jobId:j.id,confirm:true,classification:'INTERNAL'});
  const result=await processOne(worker,transport);
  assert.equal(result.job.state,'SUCCEEDED');assert.equal(calls,1);
  assert.equal(billing(ctx,'billing.balance',{}).spent,15);
  assert.equal((await processOne(worker,transport)).job,null);
});
test('ambiguous upstream result is not retried, released or switched automatically',async t=>{
  const {ctx,create,worker}=setup(t);const j=create();
  handle(ctx,'gateway.approve',{jobId:j.id,confirm:true,classification:'INTERNAL'});
  let calls=0;const transport=async()=>{calls++;throw Error('fixture timeout');};
  assert.equal((await processOne(worker,transport)).job.state,'RECONCILE');
  assert.equal((await processOne(worker,transport)).job,null);assert.equal(calls,1);
  assert.equal(billing(ctx,'billing.balance',{}).held,15);
  const row=ctx.db.prepare('SELECT hold,request_sha FROM comm_gateway_jobs WHERE id=?').get(j.id);
  assert.throws(()=>billing(ctx,'billing.release',{reservationId:row.hold}),{code:'RECONCILE_REQUIRED'});
  assert.throws(()=>handle(ctx,'gateway.reconcile',{jobId:j.id,evidenceRef:'unchecked'}),{code:'RECONCILIATION_UNVERIFIED'});
  assert.throws(()=>handle({...ctx,actor:{...ctx.actor,tenantId:'other'}},'gateway.result',{jobId:j.id}),{code:'NOT_FOUND'});
  const proof={jobId:j.id,tenantId:'factory',provider:'gateway',requestSha256:row.request_sha,confirmedNotAccepted:true};
  assert.equal(handle({...ctx,gatewayReconciliation:{checked:proof}},'gateway.reconcile',{jobId:j.id,evidenceRef:'checked'}).job.state,'NOT_ACCEPTED');
  assert.equal(billing(ctx,'billing.balance',{}).available,100);
});
