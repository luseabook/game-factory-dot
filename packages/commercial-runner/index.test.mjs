import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import {
  digestJson, handle, install, LEASE_MS, lookupResult, MAX_ATTEMPTS, MAX_RUNTIME_MS, runTrustedJob,
} from './index.mjs';
import { runOnce } from './once.mjs';

const operator = { tenantId:'studio-a', userId:'producer-a', role:'operator' };
const worker = { tenantId:'studio-a', userId:'worker-a', role:'worker' };
const outsider = { tenantId:'studio-b', userId:'worker-a', role:'worker' };
const input = {kind:'graybox-probe',projectId:'demo',versionId:'v1',buildSha256:'a'.repeat(64),seed:42};
const enqueueBody = {jobId:'job-1',input,trust:'builtin'};
const start = 100_000;
const runnerId = 'runner-1';

function setup(t, verifyRunnerInput) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  install(db); install(db);
  const call = (actor, action, body, now=start) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = handle({db,actor,now,verifyRunnerInput,
        fail(code,message,status){throw Object.assign(Error(message),{code,status});}},action,body);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  call(operator,'runner.register',{runnerId,workerUserId:worker.userId});
  return {db,call};
}

function leaseBody(job) {
  const {token,epoch,runnerEpoch} = job.lease;
  return {runnerId,jobId:job.jobId,token,epoch,runnerEpoch,inputSha256:job.inputSha256};
}
function expectCode(fn, code) {
  assert.throws(fn, error => error.code === code);
}

test('queue, claim and verify a trusted built-in against its actual immutable input', t => {
  const {db,call} = setup(t, (manifest,actor) => actor.tenantId === 'studio-a' && manifest.buildSha256 === input.buildSha256);
  assert.equal(call(operator,'runner.enqueue',enqueueBody).job.state,'QUEUED');
  const {job} = call(worker,'runner.claim',{runnerId},start+1);
  assert.equal(job.inputSha256,digestJson(input));
  assert.equal(job.lease.expiresAt,start+1+LEASE_MS);
  assert.equal(lookupResult(db,job.jobId,'studio-a'),null);
  const result = runTrustedJob(job);
  const verified = call(worker,'runner.complete',{...leaseBody(job),...result},start+2);
  assert.equal(verified.job.state,'COMPLETE');
  assert.equal(verified.resultSha256,result.resultSha256);
  const found = lookupResult(db,job.jobId,'studio-a');
  assert.equal(found.state,'SUCCEEDED');
  assert.equal(found.artifactBound,true);
  assert.equal(found.completedBy,worker.userId);
  assert.equal(found.buildSha256,input.buildSha256);
  assert.equal(found.kind,'trusted-builtin-probe-v1');
  assert.deepEqual(call(operator,'runner.get',{jobId:job.jobId}).history.map(x=>x.action),
    ['ENQUEUED','CLAIMED','BUILTIN_RESULT_VERIFIED']);
  assert.equal(call(worker,'runner.claim',{runnerId},start+3).job,null);
});

test('the same job ID is isolated to its tenant, even with identical runner and user IDs', t => {
  const {db,call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  const {job} = call(worker,'runner.claim',{runnerId},start+1);
  const otherOperator = { ...operator, tenantId: 'studio-b' };
  expectCode(() => call(outsider,'runner.claim',{runnerId}), 'RUNNER_NOT_FOUND');
  call(otherOperator,'runner.register',{runnerId,workerUserId:worker.userId});
  expectCode(() => call(outsider,'runner.complete',{...leaseBody(job),...runTrustedJob(job)}), 'RUNNER_JOB_NOT_FOUND');
  assert.deepEqual(call(otherOperator,'runner.list',{}).jobs,[]);
  call(otherOperator,'runner.enqueue',enqueueBody);
  expectCode(() => call(outsider,'runner.complete',{...leaseBody(job),...runTrustedJob(job)}), 'RUNNER_STALE_LEASE');
  call(worker,'runner.complete',{...leaseBody(job),...runTrustedJob(job)});
  assert.equal(lookupResult(db,job.jobId),null);
  assert.equal(lookupResult(db,job.jobId,'studio-b'),null);
  assert.equal(lookupResult(db,job.jobId,'studio-a').artifactBound,false);
});

test('roles and registration do not let a different user on the same tenant take a lease', t => {
  const {call} = setup(t);
  expectCode(() => call(worker,'runner.enqueue',enqueueBody),'RUNNER_ROLE_REQUIRED');
  expectCode(() => call(operator,'runner.claim',{runnerId}),'RUNNER_ROLE_REQUIRED');
  expectCode(() => call({...worker,userId:'Worker-a'},'runner.claim',{runnerId}),'RUNNER_NOT_FOUND');
  expectCode(() => call(operator,'runner.register',{runnerId,workerUserId:'new-worker'}),'RUNNER_REGISTERED');
});

test('external scripts are never queued or run and unknown build ownership is denied', t => {
  const {call} = setup(t, () => false);
  expectCode(() => call(operator,'runner.enqueue',{...enqueueBody,trust:'external'}),'RUNNER_ISOLATION_REQUIRED');
  expectCode(() => call(operator,'runner.enqueue',{...enqueueBody,input:{...input,kind:'user-code'}}),'RUNNER_ISOLATION_REQUIRED');
  expectCode(() => call(operator,'runner.enqueue',{...enqueueBody,input:{...input,script:'echo should-not-run'}}),'RUNNER_BAD_INPUT');
  expectCode(() => call(operator,'runner.enqueue',enqueueBody),'RUNNER_INPUT_NOT_AUTHORIZED');
  assert.equal(call(worker,'runner.claim',{runnerId}).job,null);
});

test('expired lease rejects late receipt exactly at deadline; reclaim issues fresh proof', t => {
  const {call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  const {job:first} = call(worker,'runner.claim',{runnerId});
  const expired = start + LEASE_MS;
  expectCode(() => call(worker,'runner.complete',{...leaseBody(first),...runTrustedJob(first)},expired), 'RUNNER_LEASE_EXPIRED');
  const {job:second} = call(worker,'runner.claim',{runnerId},expired);
  assert.equal(second.lease.epoch,2);
  assert.notEqual(second.lease.token,first.lease.token);
  expectCode(() => call(worker,'runner.renew',leaseBody(first),expired), 'RUNNER_STALE_LEASE');
  assert.equal(call(worker,'runner.complete',{...leaseBody(second),...runTrustedJob(second)},expired).job.state,'COMPLETE');
});

test('bounded infrastructure retry exhausts without creating a quality failure', t => {
  const {db,call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  for (let i=0; i<MAX_ATTEMPTS; i++) {
    const {job} = call(worker,'runner.claim',{runnerId},start+i*2);
    const report = call(worker,'runner.retry',{...leaseBody(job),reason:'collector_failure'},start+i*2+1);
    assert.equal(report.job.state,i+1 === MAX_ATTEMPTS ? 'INFRA_FAILED' : 'QUEUED');
  }
  assert.equal(call(worker,'runner.claim',{runnerId},start+MAX_ATTEMPTS*2).job,null);
  assert.equal(lookupResult(db,enqueueBody.jobId,'studio-a'),null);
  assert.equal(call(operator,'runner.get',{jobId:enqueueBody.jobId}).job.lastInfraReason,'collector_failure');
});

test('operator fences old receipts and can permanently disable a worker registration', t => {
  const {call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  const {job:first} = call(worker,'runner.claim',{runnerId});
  const fenced = call(operator,'runner.fence',{runnerId},start+1);
  assert.equal(fenced.runner.epoch,2);
  assert.equal(fenced.fencedJobs,1);
  const {job:second} = call(worker,'runner.claim',{runnerId},start+2);
  expectCode(() => call(worker,'runner.complete',{...leaseBody(first),...runTrustedJob(first)},start+3),'RUNNER_STALE_LEASE');
  call(operator,'runner.fence',{runnerId,disable:true},start+3);
  expectCode(() => call(worker,'runner.complete',{...leaseBody(second),...runTrustedJob(second)},start+4),'RUNNER_DISABLED');
  expectCode(() => call(worker,'runner.claim',{runnerId},start+4),'RUNNER_DISABLED');
});

test('worker cannot have two live jobs and renewal is capped by attempt wall time', t => {
  const {call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  call(operator,'runner.enqueue',{...enqueueBody,jobId:'job-2'});
  const {job} = call(worker,'runner.claim',{runnerId});
  expectCode(() => call(worker,'runner.claim',{runnerId},start+1),'RUNNER_BUSY');
  for (const offset of [50_000,100_000,150_000]) {
    const renewal = call(worker,'runner.renew',leaseBody(job),start+offset);
    assert.equal(renewal.expiresAt,start+Math.min(offset+LEASE_MS,MAX_RUNTIME_MS));
  }
  expectCode(() => call(worker,'runner.renew',leaseBody(job),start+MAX_RUNTIME_MS),'RUNNER_LEASE_EXPIRED');
});

test('bad input digest, wrong actual bytes, invented result and oversized payload never complete', t => {
  const {db,call} = setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  const {job} = call(worker,'runner.claim',{runnerId});
  const proof = leaseBody(job);
  const result = runTrustedJob(job);
  expectCode(() => call(worker,'runner.complete',{...proof,...result,inputSha256:'b'.repeat(64)}),'RUNNER_INPUT_MISMATCH');
  expectCode(() => call(worker,'runner.complete',{...proof,...result,resultSha256:'b'.repeat(64)}),'RUNNER_RESULT_DIGEST');
  const invented = {...result.result,evidence:{...result.result.evidence,pass:false}};
  expectCode(() => call(worker,'runner.complete',{...proof,result:invented,resultSha256:digestJson(invented)}),'RUNNER_RESULT_NOT_VERIFIED');
  expectCode(() => call(worker,'runner.complete',{...proof,result:{tooLong:'x'.repeat(20_000)},resultSha256:result.resultSha256}),'RUNNER_BAD_RESULT');
  assert.equal(lookupResult(db,job.jobId),null);
  assert.equal(call(operator,'runner.get',{jobId:job.jobId}).job.state,'RUNNING');
  assert.throws(() => runTrustedJob({...job,inputSha256:'b'.repeat(64)}), /digest mismatch/);
});

test('canonical JSON gives the same digest across object key order', () => {
  assert.equal(digestJson({b:1,a:[3,2]}),digestJson({a:[3,2],b:1}));
  assert.notEqual(digestJson({a:[3,2]}),digestJson({a:[2,3]}));
  assert.throws(() => digestJson({nested:{x:NaN}}), /JSON value/);
});

test('one-shot worker claims a real job, replays it, and receives a verified HTTP receipt', async t => {
  const { db,call }=setup(t);
  call(operator,'runner.enqueue',enqueueBody);
  const credential='T'.repeat(32), keys=[];
  const srv=createServer(async (req,res)=>{
    try {
      assert.equal(req.headers.authorization,`Bearer ${credential}`);
      assert.equal(req.url,'/commercial/api');
      assert.equal(req.method,'POST');
      let json='';
      for await (const chunk of req.setEncoding('utf8')) json+=chunk;
      const { action,body }=JSON.parse(json);
      keys.push(req.headers['idempotency-key']);
      const result=call(worker,action,body);
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(e.status||500,{'Content-Type':'application/json'});
      res.end(JSON.stringify({error:{code:e.code}}));
    }
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>srv.close(resolve)));
  const args={port:srv.address().port,runnerId,token:credential};
  const result=await runOnce(args);
  assert.equal(result.worked,true);
  assert.match(keys[0],/^runner-claim:/);
  assert.match(keys[1],/^runner-complete:[0-9a-f]{64}$/);
  assert.equal(result.resultSha256,lookupResult(db,enqueueBody.jobId,'studio-a').evidenceSha256);
  assert.deepEqual(await runOnce(args),{worked:false});
  await assert.rejects(runOnce({...args,port:'https://example.com'}), /TCP port/);
});
