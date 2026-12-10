import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { simulate } from '../graybox/engine.mjs';
import { renderFrame } from '../commercial-stream/frame.mjs';
import { install, handle, prepareBuyerFrame,prepareBuyerCleanup,policy } from './index.mjs';

const epoch=Date.UTC(2026,9,11,15,59,50);
const listingId='public-003';
const seller={tenantId:'seller-studio',userId:'private-seller-name',role:'owner'};
const buyer={tenantId:'test-buyer',userId:'private-buyer-name',role:'buyer'};
const otherActor={...buyer,userId:'other-buyer'};
const distant={...buyer,tenantId:'other-studio'};
const hash=x=>createHash('sha256').update(x).digest('hex');
const err=code=>e=>e.code===code;
const fixtureProof='approved-preview-reference';

function fixture(t){
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');install(db);install(db);
  t.after(()=>db.close());
  const rights={listingId,sellerTenantId:seller.tenantId,versionId:'private-version',buildSha256:'b'.repeat(64),ownerEpoch:1,state:'ACTIVE',licensed:true,licenseSha256:'c'.repeat(64),eligible:true,kernel:'switchlane-v1'};
  const f={db,rights,now:epoch,admit:true,clean:true,mode:'VERIFIED',pinned:null,pool:'private-attested-pool'};
  function params(actor){return {db,now:f.now,actor,
    fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});},
    resolveBuyerPreview:({listingId:id,purpose,actor:requestActor,proofRef})=>{
      if(id!==listingId||purpose==='buyer'&&proofRef!==fixtureProof||purpose==='publish'&&proofRef!=='licensed-clip-proof'||purpose==='clip'&&requestActor!==null)return null;
      return f.rights;
    },
    resolveBuyerPool:()=>f.admit?{poolId:f.pool,attestationSha256:'d'.repeat(64),expiresAt:epoch+600_000,healthy:true,dedicated:true,isolated:true,capacity:1}:null,
    confirmBuyerCleanup:()=>f.clean,
    // The test receives independently projected raster bytes as an already-verified broker response.
    resolveIsolatedBuyerFrame:request=>{
      if(f.mode==='PENDING')return null;
      if(f.mode==='TECHNICAL_FAILURE')return {status:f.mode,requestSha256:request.requestSha256};
      if(f.mode==='UNSAFE')return {status:'VERIFIED',requestSha256:request.requestSha256,bytes:Buffer.from('invalid raster fixture'),sha256:hash('invalid raster fixture')};
      const outcome=request.action?simulate({scenario:request.scenario,seed:request.seed,action:request.action}):null;
      const bytes=renderFrame({...request,outcome,elapsed:request.elapsedMs});
      return {status:'VERIFIED',requestSha256:f.pinned??request.requestSha256,sha256:hash(bytes),bytes};
    }
  };}
  f.call=(action,body,actor=buyer)=>{
    db.exec('BEGIN IMMEDIATE');
    try{const out=handle(params(actor),action,body);db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  f.open=(key,actor=buyer)=>f.call('buyerpreview.open',{listingId,proofRef:fixtureProof,requestId:key},actor).session;
  f.request=sessionId=>prepareBuyerFrame(params(buyer),{sessionId});
  f.cleanup=sessionId=>prepareBuyerCleanup(params(buyer),{sessionId});
  return f;
}

function chunks(b){
  assert.deepEqual([...b.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  const items=[];for(let offset=8;offset<b.length;){const size=b.readUInt32BE(offset);items.push({tag:b.toString('ascii',offset+4,offset+8),data:b.subarray(offset+8,offset+8+size)});offset+=size+12;}
  return items;
}

test('only a currently licensed seller may create a genuinely animated 12 second anonymous storefront asset',t=>{
  const f=fixture(t);
  const request={listingId,licenseRef:'licensed-clip-proof'};
  assert.throws(()=>f.call('buyerpreview.clip',{listingId},null),err('NOT_FOUND'));
  assert.throws(()=>f.call('buyerpreview.publish_clip',request,buyer),err('BUYER_PREVIEW_UNAVAILABLE'));
  f.rights.licensed=false;
  assert.throws(()=>f.call('buyerpreview.publish_clip',request,seller),err('BUYER_PREVIEW_UNAVAILABLE'));
  f.rights.licensed=true;
  const published=f.call('buyerpreview.publish_clip',request,seller);
  assert.equal(f.call('buyerpreview.publish_clip',request,seller).sha256,published.sha256);
  const {clip}=f.call('buyerpreview.clip',{listingId},null);
  assert.equal(clip.mimeType,'image/apng');assert.equal(clip.durationMs,12_000);
  const bytes=Buffer.from(clip.data,'base64');assert.equal(hash(bytes),clip.sha256);
  const info=chunks(bytes), controls=info.filter(c=>c.tag==='fcTL');
  assert.equal(controls.length,48);assert.equal(info.find(c=>c.tag==='acTL').data.readUInt32BE(4),1);
  assert.equal(controls.reduce((sum,c)=>sum+1000*c.data.readUInt16BE(20)/c.data.readUInt16BE(22),0),12_000);
  assert.ok(info.every(c=>['IHDR','acTL','fcTL','IDAT','fdAT','IEND'].includes(c.tag)));
  assert.ok(new Set(info.filter(c=>c.tag==='fdAT').map(c=>hash(c.data.subarray(4)))).size>15,'actual raster changes, not a repeated placeholder');
  assert.deepEqual(Object.keys(clip).sort(),['data','durationMs','encoding','frames','height','mimeType','sha256','width']);
  f.rights.state='DELISTED';
  assert.throws(()=>f.call('buyerpreview.clip',{listingId},null),err('NOT_FOUND'));
});

test('queued admission is idempotent and cancellation refunds the original business day once',t=>{
  const f=fixture(t);f.admit=false;
  const first=f.open('stable-request');
  assert.deepEqual(f.open('stable-request'),first);
  assert.equal(first.phase,'QUEUED');assert.equal(first.quota,'HELD');
  assert.equal(f.call('buyerpreview.attach',{sessionId:first.id}).availability,'WAITING_ATTESTED_POOL');
  assert.equal(f.call('buyerpreview.frame',{sessionId:first.id}).frame,null);
  assert.equal(f.request(first.id),null);
  assert.throws(()=>f.call('buyerpreview.status',{sessionId:first.id},otherActor),err('NOT_FOUND'));
  const originalDay=f.db.prepare('SELECT business_day FROM buyer_preview_sessions WHERE id=?').get(first.id).business_day;
  f.now+=15_000; // next Asia/Shanghai day
  assert.equal(f.call('buyerpreview.close',{sessionId:first.id}).session.quota,'REFUNDED');
  assert.equal(f.call('buyerpreview.close',{sessionId:first.id}).session.phase,'CANCELLED');
  const refunds=f.db.prepare("SELECT detail FROM buyer_preview_audit WHERE event='QUOTA_REFUNDED'").all();
  assert.equal(refunds.length,1);assert.equal(JSON.parse(refunds[0].detail).businessDay,originalDay);
  assert.equal(f.open('stable-request').phase,'CANCELLED');
});

test('net preview time advances only with consecutive verified live frames and paired inputs',t=>{
  const f=fixture(t);
  const s={sessionId:f.open('play-request').id};
  assert.equal(f.call('buyerpreview.attach',s).session.phase,'READY');
  const request=f.request(s.sessionId);assert.deepEqual(f.request(s.sessionId),request);
  assert.match(request.requestSha256,/^[a-f0-9]{64}$/u);
  assert.equal(f.call('buyerpreview.frame',s).session.netElapsedMs,0);
  assert.equal(f.call('buyerpreview.input',{...s,seq:1,action:'DIRECT'}).session.phase,'ANIMATING');
  assert.equal(f.request(s.sessionId),null,'do not contact broker while this session is frame-limited');
  assert.throws(()=>f.call('buyerpreview.frame',s),err('BUYER_PREVIEW_RATE_LIMIT'));
  f.now+=6000;
  assert.notEqual(f.request(s.sessionId).requestSha256,request.requestSha256);
  assert.equal(f.call('buyerpreview.frame',s).session.netElapsedMs,0,'a disconnect does not spend net play time');
  f.pinned=request.requestSha256;
  f.now+=100;
  const stale=f.call('buyerpreview.frame',s);
  assert.equal(stale.availability,'WAITING_FRAME');assert.equal(stale.session.netElapsedMs,0);assert.equal(stale.frame,null);
  f.pinned=null;
  f.now+=600;f.call('buyerpreview.frame',s);
  f.now+=550;const pendingRaster=f.call('buyerpreview.frame',s);
  assert.equal(pendingRaster.session.netElapsedMs,1250);assert.equal(pendingRaster.result,null,'do not claim a result the returned pixels do not yet depict');
  f.now+=100;const done=f.call('buyerpreview.frame',s);
  assert.equal(done.frame.shownNetMs,1250);assert.equal(done.result.won,true);assert.equal(done.result.reason,'docked');
  assert.ok(chunks(Buffer.from(done.frame.data,'base64')).every(c=>['IHDR','IDAT','IEND'].includes(c.tag)));
  assert.ok(!Object.hasOwn(done,'requestSha256')&&!Object.hasOwn(done.session,'poolId')&&!Object.hasOwn(done.result,'trace'));
  for(let k=0;k<64&&f.call('buyerpreview.status',s).session.phase!=='COMPLETED';k++){
    f.now+=750;const frame=f.call('buyerpreview.frame',s);assert.ok(frame.session.netElapsedMs<=policy.netMs);
  }
  const completed=f.call('buyerpreview.status',s).session;
  assert.equal(completed.netElapsedMs,45_000);assert.equal(completed.quota,'USED');assert.equal(f.call('buyerpreview.frame',s).frame,null);
});

test('trusted technical failure refunds once; isolated capacity stays reserved until cleanup attests',t=>{
  const f=fixture(t);
  const s={sessionId:f.open('first-failure').id};f.call('buyerpreview.attach',s);
  const next={sessionId:f.open('separate-tenant',distant).id};
  assert.equal(f.call('buyerpreview.attach',next,distant).availability,'WAITING_CAPACITY');
  f.mode='PENDING';
  assert.equal(f.call('buyerpreview.frame',s).session.quota,'USED','pending evidence is not an authoritative failure');
  f.now+=125;f.mode='TECHNICAL_FAILURE';f.clean=false;
  const ended=f.call('buyerpreview.frame',s);
  assert.equal(ended.session.phase,'DRAINING');assert.equal(ended.session.quota,'REFUNDED');
  const teardown=f.cleanup(s.sessionId);
  assert.equal(teardown.poolId,f.pool);assert.match(teardown.requestSha256,/^[a-f0-9]{64}$/u);
  assert.deepEqual(f.cleanup(s.sessionId),teardown);
  assert.equal(f.call('buyerpreview.attach',next,distant).availability,'WAITING_CAPACITY');
  assert.equal(f.call('buyerpreview.frame',s).frame,null);
  f.clean=true;f.mode='VERIFIED';
  assert.equal(f.call('buyerpreview.attach',next,distant).session.phase,'READY');
  assert.equal(f.call('buyerpreview.status',s).session.phase,'FAILED');
  assert.equal(f.cleanup(s.sessionId),null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM buyer_preview_audit WHERE session_id=? AND event='QUOTA_REFUNDED'").get(s.sessionId).n,1);
});

test('the private lease pauses without spending time and revocation blocks any subsequent pixels',t=>{
  const f=fixture(t);const p={sessionId:f.open('pausable').id};
  f.call('buyerpreview.attach',p);
  f.call('buyerpreview.frame',p);f.now+=500;f.call('buyerpreview.frame',p);
  assert.equal(f.call('buyerpreview.pause',p).session.phase,'PAUSED');
  f.now+=50_000;
  assert.equal(f.call('buyerpreview.status',p).session.netElapsedMs,500);
  f.call('buyerpreview.attach',p);assert.equal(f.call('buyerpreview.frame',p).session.netElapsedMs,500);
  f.rights.ownerEpoch=2;
  const revoked=f.call('buyerpreview.frame',p);
  assert.equal(revoked.session.phase,'REVOKED');assert.equal(revoked.frame,null);
});

test('an invalid isolated raster never leaves the control plane and is not charged to the buyer',t=>{
  const f=fixture(t),s={sessionId:f.open('invalid-frame').id};f.call('buyerpreview.attach',s);f.mode='UNSAFE';
  const stopped=f.call('buyerpreview.frame',s);
  assert.equal(stopped.frame,null);assert.equal(stopped.session.phase,'FAILED');assert.equal(stopped.session.quota,'REFUNDED');
});
