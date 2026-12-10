import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash,randomBytes,randomUUID } from 'node:crypto';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { install, handle, deliveryHistory, materialTypes } from '../packages/commercial-delivery/index.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
const legalBuild='b'.repeat(64), legalSource='a'.repeat(64), projectId='project-a';
const owner={tenantId:'studio-a',userId:'owner-a',role:'owner'};
const recipient={tenantId:'studio-a',userId:'reviewer-a',role:'reviewer'};
const alternate={tenantId:'studio-a',userId:'reviewer-b',role:'reviewer'};
const outsider={tenantId:'studio-b',userId:'owner-b',role:'owner'};
const seedTime=1_800_000_000_000;
const errorCode=code=>error=>error.code===code;

function setup(t) {
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');install(db);install(db);
  t.after(()=>db.close());
  const state={project:{id:projectId,tenantId:owner.tenantId,ownerEpoch:1,versionId:'version-a',buildSha256:legalBuild,state:'APPROVED_SELF'},now:seedTime,lock:false};
  const trusted=new Set();
  const fail=(code,message,status)=>{throw Object.assign(new Error(message),{code,status});};
  const call=(action,body={},actor=owner)=>{
    const ctx={db,actor,now:state.now,resolveProject:id=>id===state.project.id?state.project:null,fail,
      verifyArtifact:proof=>trusted.has(JSON.stringify([proof.kind,proof.project.buildSha256,proof.sha256,proof.sourceSnapshotSha256,proof.sourceLineCount,proof.sourceRanges??null])),
      verifyRecipient:who=>[owner,recipient,alternate,outsider].some(person=>person.tenantId===who.tenantId&&person.userId===who.userId),
      assertDeliveryAllowed:(project,scope)=>{if(state.lock)fail('MARKET_FROZEN',`Scope frozen while listed: ${scope.stage}`,409);}};
    db.exec('BEGIN IMMEDIATE');
    try {const result=handle(ctx,action,body);db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const metadata=(text,file='game-archive.json')=>{
    const bytes=Buffer.from(text);
    return {projectId,buildSha256:state.project.buildSha256,filename:file,base64:bytes.toString('base64'),sha256:hash(bytes)};
  };
  function register(kind,text,extra={}) {
    const body={...metadata(text),kind,...extra};
    trusted.add(JSON.stringify([kind,body.buildSha256,body.sha256,body.sourceSnapshotSha256??null,body.sourceLineCount??null,body.sourceRanges??null]));
    return call('delivery.register',body).artifact;
  }
  const authorize=(artifact,purpose='INTERNAL_REVIEW',who=recipient,ttlMs)=>call('delivery.grant',{
    projectId,artifactId:artifact.id,buildSha256:artifact.buildSha256,recipientTenantId:who.tenantId,recipientUserId:who.userId,purpose,...(ttlMs?{ttlMs}:{})
  }).grant;
  return {db,state,call,metadata,register,authorize};
}

test('authorized payload is audited before one-time access; hash, role, and context are checked', t=>{
  const f=setup(t);
  assert.throws(()=>f.call('delivery.register',{...f.metadata('unregistered synthetic fixture'),kind:'PLAYABLE_PACKAGE'}),errorCode('ARTIFACT_NOT_VERIFIED'));
  assert.throws(()=>f.call('delivery.register',{...f.metadata('corrupted bytes'),kind:'PLAYABLE_PACKAGE',sha256:'0'.repeat(64)}),errorCode('ARTIFACT_HASH_MISMATCH'));
  assert.throws(()=>f.call('delivery.register',{...f.metadata('corrupted bytes'),kind:'PLAYABLE_PACKAGE'},recipient),errorCode('FORBIDDEN'));
  const payload='synthetic registered playable package';
  const artifact=f.register('PLAYABLE_PACKAGE',payload);
  assert.throws(()=>f.authorize(artifact,'OWNER_EXPORT',outsider),errorCode('CROSS_TENANT_DELIVERY_NOT_ENABLED'));
  assert.throws(()=>f.call('delivery.list',{projectId},outsider),errorCode('NOT_FOUND'));
  const grant=f.authorize(artifact);
  const reader=f.call('delivery.list',{projectId},recipient);
  assert.equal(reader.grants.length,1);
  assert.equal(reader.artifacts.length,0);
  assert.equal(f.call('delivery.list',{projectId},alternate).grants.length,0);
  assert.equal(f.db.prepare('SELECT event FROM delivery_audit WHERE seq=?').get(grant.auditSequence).event,'DELIVERY_GRANTED');
  assert.throws(()=>f.call('delivery.ticket',{grantId:grant.id},alternate),errorCode('DELIVERY_UNAVAILABLE'));
  const ticket=f.call('delivery.ticket',{grantId:grant.id},recipient);
  const replacement=f.call('delivery.ticket',{grantId:grant.id},recipient);
  assert.notEqual(replacement.token,ticket.token);
  assert.throws(()=>f.call('delivery.redeem',{token:ticket.token},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  assert.throws(()=>f.call('delivery.redeem',{token:replacement.token},outsider),errorCode('DELIVERY_UNAVAILABLE'));
  assert.equal(f.db.prepare('SELECT token_hash FROM delivery_tickets WHERE grant_id=?').get(grant.id).token_hash,hash(replacement.token));
  const r=f.call('delivery.redeem',{token:replacement.token},recipient);
  assert.equal(Buffer.from(r.artifact.base64,'base64').toString(),payload);
  assert.equal(r.artifact.sha256,artifact.sha256);
  assert.equal(r.artifact.versionId,'version-a');
  assert.equal(r.artifact.buildSha256,legalBuild);
  assert.throws(()=>f.call('delivery.redeem',{token:replacement.token},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  assert.throws(()=>f.call('delivery.ticket',{grantId:grant.id},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  const logged=f.db.prepare('SELECT event,detail FROM delivery_audit ORDER BY seq').all();
  assert.deepEqual(logged.map(e=>e.event),['DELIVERY_ARTIFACT_REGISTERED','DELIVERY_GRANTED','DELIVERY_TICKET_ISSUED','DELIVERY_TICKET_ISSUED','DELIVERY_REDEEMED']);
  assert.ok(logged.every(e=>!e.detail.includes(replacement.token)&&!e.detail.includes(payload)));
  assert.throws(()=>f.db.exec('DELETE FROM delivery_audit'),/append-only/);
});

test('expiry, revoke, market freeze, changed ownership, and changed build invalidate delivery',t=>{
  const f=setup(t);
  const artifact=f.register('FULL_PROJECT','full source snapshot fixture',{sourceSnapshotSha256:legalSource});
  assert.throws(()=>f.authorize(artifact,'SUBMISSION_PREP'),errorCode('BAD_INPUT'));
  const locked=f.authorize(artifact,'OWNER_EXPORT');
  const {token}=f.call('delivery.ticket',{grantId:locked.id},recipient);
  f.state.lock=true;
  assert.throws(()=>f.authorize(artifact,'OWNER_EXPORT'),errorCode('MARKET_FROZEN'));
  assert.throws(()=>f.call('delivery.redeem',{token},recipient),errorCode('MARKET_FROZEN'));
  f.state.lock=false;

  f.state.project={...f.state.project,versionId:'version-b'};
  assert.throws(()=>f.call('delivery.redeem',{token},recipient),errorCode('DELIVERY_UNAVAILABLE'),'identical build bytes cannot authorize a different version');
  f.state.project={...f.state.project,versionId:'version-a'};

  f.state.project={...f.state.project,buildSha256:'e'.repeat(64)};
  assert.throws(()=>f.call('delivery.redeem',{token},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  f.state.project={...f.state.project,buildSha256:legalBuild};
  const revoked=f.call('delivery.revoke',{grantId:locked.id,reason:'Operator cancelled private access'});
  assert.equal(f.call('delivery.revoke',{grantId:locked.id,reason:'Repeated request'}).revokedAt,revoked.revokedAt);
  assert.throws(()=>f.call('delivery.redeem',{token},recipient),errorCode('DELIVERY_UNAVAILABLE'));

  const expiring=f.authorize(artifact,'OWNER_EXPORT',recipient,1000);
  const short=f.call('delivery.ticket',{grantId:expiring.id},recipient);
  assert.equal(short.expiresAt,f.state.now+1000);
  f.state.now+=1000;
  assert.throws(()=>f.call('delivery.redeem',{token:short.token},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  const former=f.authorize(artifact,'OWNER_EXPORT');
  const formerTicket=f.call('delivery.ticket',{grantId:former.id},recipient);
  f.state.project={...f.state.project,tenantId:outsider.tenantId,ownerEpoch:2};
  assert.throws(()=>f.call('delivery.redeem',{token:formerTicket.token},recipient),errorCode('DELIVERY_UNAVAILABLE'));
  assert.throws(()=>f.call('delivery.list',{projectId}),errorCode('NOT_FOUND'));
  assert.deepEqual(f.call('delivery.list',{projectId},outsider).grants,[]);
  const history=deliveryHistory(f.db,projectId);
  assert.equal(history.counts.FULL_PROJECT,3,'Expired, authorized-but-unused and revoked grants remain historical');
  assert.equal(history.watermark,former.auditSequence);
});

test('excerpt coverage cannot reconstruct the full project via multiple users; material snapshots never imply external acceptance',t=>{
  const f=setup(t);
  const head=f.register('SOURCE_EXCERPT','source lines 1…5 fixture',{sourceSnapshotSha256:legalSource,sourceLineCount:10,sourceRanges:[{start:1,end:5}]});
  const tail=f.register('SOURCE_EXCERPT','source lines 6…10 fixture',{sourceSnapshotSha256:legalSource,sourceLineCount:10,sourceRanges:[{start:6,end:10}]});
  const hg=f.authorize(head,'SUBMISSION_PREP');
  f.call('delivery.revoke',{grantId:hg.id,reason:'Keep history but stop access'});
  assert.throws(()=>f.authorize(tail,'SUBMISSION_PREP',alternate),errorCode('FULL_PROJECT_REQUIRED'));
  assert.equal(deliveryHistory(f.db,projectId).counts.SOURCE_EXCERPT,1);
  const listBody={projectId,buildSha256:legalBuild};
  const empty=f.call('materials.prepare',{...listBody,inputs:[]}).checklist;
  assert.equal(empty.status,'DRAFT_WITH_GAPS');
  assert.equal(empty.missing.length,materialTypes.length);
  const inputs=[{type:'SOURCE_EXCERPT',artifactId:head.id}];
  for(const type of materialTypes.slice(1)) {
    const bytes=f.metadata(`Synthetic fixture input for ${type}`,`${type}.txt`);
    const saved=f.call('materials.register',{...bytes,type});
    assert.equal(saved.validation,'HASH_AND_VERSION_BOUND_ONLY');
    assert.throws(()=>f.authorize(saved.artifact,'SUBMISSION_PREP'),errorCode('BAD_INPUT'));
    inputs.push({type,artifactId:saved.artifact.id});
  }
  const checklist=f.call('materials.prepare',{...listBody,inputs}).checklist;
  assert.equal(checklist.status,'READY_FOR_HUMAN_REVIEW');
  assert.equal(checklist.registration,'NOT_VERIFIED');
  assert.equal(checklist.submission,'NOT_SUBMITTED');
  assert.equal(checklist.channelAcceptance,'NOT_VERIFIED');
  assert.equal(checklist.inputs[0].sha256,head.sha256);
  assert.match(checklist.snapshotSha256,/^[a-f0-9]{64}$/u);
  assert.equal(f.call('materials.list',{projectId},recipient).checklists.length,2);
  assert.throws(()=>f.call('materials.list',{projectId},outsider),errorCode('NOT_FOUND'));
  assert.throws(()=>f.call('materials.prepare',{...listBody,buildSha256:'c'.repeat(64),inputs}),errorCode('BUILD_MISMATCH'));
});

test('commercial HTTP issues private delivery only to the intended authenticated user and never caches its secrets in receipts', {timeout:15_000}, async t=>{
  // Explicitly synthetic trusted provenance fixture; this does not assert real quality approval, channel acceptance, or a production entitlement.
  const { install:installProduction }=await import('../packages/commercial-production/index.mjs');
  const dir=await mkdtemp(join(tmpdir(),'gf-commercial-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dbPath=join(dir,'commercial.db');
  const cfgPath=join(dir,'identities.json');
  const authorityPath=join(dir,'authority.json');
  const principals=[owner,recipient,outsider].map(person=>({...person,token:randomBytes(32).toString('base64url')}));
  await writeFile(cfgPath,JSON.stringify({principals:principals.map(({token,...p})=>({...p,tokenHash:hash(token)}))}),{mode:0o600});
  const file=Buffer.from('trusted delivery fixture bytes'), versionId='stage-fixture-version';
  const input={projectId,buildSha256:legalBuild,versionId,kind:'PLAYABLE_PACKAGE',sha256:hash(file),filename:'fixture-manifest.json'};
  await writeFile(authorityPath,JSON.stringify({artifacts:[{...input,tenantId:owner.tenantId,ownerEpoch:1}]}),{mode:0o600});
  const seedDb=new DatabaseSync(dbPath);
  seedDb.exec('PRAGMA foreign_keys=ON');installProduction(seedDb);
  const stamp='2025-01-01T00:00:00.000Z';
  seedDb.prepare('INSERT INTO gf_prod_batches VALUES(?,?,?,?,?,?,?,?)').run('seeded-batch',owner.tenantId,'fixture-batch',owner.userId,legalSource,'{}','{}',stamp);
  seedDb.prepare('INSERT INTO gf_prod_projects VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(projectId,owner.tenantId,1,'seeded-batch','fixture-candidate','QA only',owner.userId,2,'APPROVED_SELF',versionId,stamp,stamp);
  seedDb.prepare('INSERT INTO gf_prod_versions VALUES(?,?,?,?,?,?,?,?)').run(versionId,projectId,owner.tenantId,1,null,0,JSON.stringify({build:{buildSha256:legalBuild},ledger:{rulesetId:'fixture-rule'},quality:{id:'fixture-quality',verdict:'PASS',assessment:{total:85}},decision:{id:'fixture-decision',decision:'SELF_USE'}}),stamp);
  seedDb.close();

  const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
  const {port}=socket.address();await new Promise((resolve,reject)=>socket.close(error=>error?reject(error):resolve()));
  const origin=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:new URL('../',import.meta.url),env:{...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:dbPath,FACTORY_COMMERCIAL_IDENTITIES:cfgPath,FACTORY_COMMERCIAL_AUTHORITY:authorityPath},stdio:['ignore','pipe','pipe']});
  let logs='';for(const s of [child.stdout,child.stderr])s.on('data',chunk=>{logs=(logs+chunk).slice(-5000);});
  child.on('error',error=>{logs+=error.message;});
  const close=once(child,'close');
  const stop=async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await close;};
  t.after(stop);
  let ready=false;
  for(let i=0;i<75;i++){
    if(child.exitCode!==null)break;
    try { if((await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(150)})).ok){ready=true;break;} } catch { /* wait for process */ }
    await delay(40);
  }
  assert.ok(ready,`commercial service not ready: ${logs}`);
  async function post(action,body,actor,key=randomUUID()){
    const res=await fetch(origin+'/commercial/api',{method:'POST',headers:{'content-type':'application/json',origin,'idempotency-key':key,...(actor?{authorization:'Bearer '+actor.token}:{})},body:JSON.stringify({action,body}),signal:AbortSignal.timeout(3500)});
    return {status:res.status,data:await res.json()};
  }
  const [issuer,reviewer,other]=principals;
  assert.equal((await post('delivery.list',{projectId})).status,401);
  assert.equal((await post('delivery.list',{projectId},other)).status,404);
  const registered=await post('delivery.register',{...input,base64:file.toString('base64')},issuer);
  assert.equal(registered.status,200,JSON.stringify(registered.data.error));
  const grant=await post('delivery.grant',{projectId,buildSha256:legalBuild,artifactId:registered.data.artifact.id,recipientTenantId:reviewer.tenantId,recipientUserId:reviewer.userId,purpose:'INTERNAL_REVIEW'},issuer);
  assert.equal(grant.status,200,JSON.stringify(grant.data.error));
  assert.equal((await post('delivery.ticket',{grantId:grant.data.grant.id},issuer)).status,403);
  const ticketKey=randomUUID();
  const issued=await post('delivery.ticket',{grantId:grant.data.grant.id},reviewer,ticketKey);
  assert.equal(issued.status,200,JSON.stringify(issued.data.error));
  const { token }=issued.data;
  assert.equal((await post('delivery.redeem',{token},other)).status,403);
  const redeemKey=randomUUID();
  const redeemed=await post('delivery.redeem',{token},reviewer,redeemKey);
  assert.equal(redeemed.status,200,JSON.stringify(redeemed.data.error));
  assert.equal(redeemed.data.artifact.base64,file.toString('base64'));
  assert.equal((await post('delivery.redeem',{token},reviewer,redeemKey)).status,403);
  await stop();
  const auditDb=new DatabaseSync(dbPath);
  try {
    assert.equal(auditDb.prepare('SELECT count(*) count FROM commercial_receipt WHERE operation_key IN (?,?)').get(ticketKey,redeemKey).count,0);
    assert.equal(auditDb.prepare("SELECT count(*) count FROM delivery_audit WHERE event='DELIVERY_REDEEMED'").get().count,1);
    assert.equal(auditDb.prepare('SELECT token_hash FROM delivery_tickets WHERE grant_id=?').get(grant.data.grant.id).token_hash,hash(token));
  } finally { auditDb.close(); }
});
