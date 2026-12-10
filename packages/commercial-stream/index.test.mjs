import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { DEFAULT_SEED,simulate } from '../graybox/engine.mjs';
import { install,handle,limits } from './index.mjs';

const epoch=Date.UTC(2026,5,30,10);
const build='f'.repeat(64),versionId='build-v1';
const owner={tenantId:'studio-a',userId:'owner-a',role:'owner'};
const reviewer={...owner,userId:'reviewer-a',role:'reviewer'};
const second={...reviewer,userId:'reviewer-2'};
const outsider={tenantId:'studio-b',userId:'owner-b',role:'owner'};
const platformGuest={...owner,userId:'guest-a',role:'buyer'};
const req={projectId:'project-a',buildSha256:build,versionId};
const code=value=>err=>err.code===value;

function fixture(t){
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');install(db);install(db);
  t.after(()=>db.close());
  const objects={};for(const suffix of ['a','b','c']){
    const id=`project-${suffix}`;
    objects[id]={id,tenantId:`studio-${suffix}`,versionId,buildSha256:build,ownerEpoch:1,state:'WAITING_PLAYTEST',qualityStatus:'PASS'};
  }
  const c={db,now:epoch,objects,scope:true};
  c.use=(action,body,actor=owner)=>{
    const ctx={db,now:c.now,actor,resolveProject:id=>objects[id],verifyStreamProject:()=>c.scope,fail:(code,message,status)=>{throw Object.assign(new Error(message),{code,status});}};
    db.exec('BEGIN IMMEDIATE');
    try{const out=handle(ctx,action,body);db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}
  };
  return c;
}

function assertFrame(frame){
  assert.equal(frame.mimeType,'image/png');assert.equal(frame.encoding,'base64');
  assert.equal(frame.width,limits.width);assert.equal(frame.height,limits.height);
  const png=Buffer.from(frame.data,'base64');
  assert.ok(png.length<110_000,'bounded projected frame');
  assert.deepEqual([...png.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  assert.equal(png.toString('ascii',12,16),'IHDR');
  assert.equal(png.readUInt32BE(16),limits.width);assert.equal(png.readUInt32BE(20),limits.height);
  const chunks=[];let i=8;
  while(i<png.length){
    const n=png.readUInt32BE(i),type=png.toString('ascii',i+4,i+8);
    assert.ok(['IHDR','IDAT','IEND'].includes(type),'image contains no metadata/source chunks');
    if(type==='IDAT')chunks.push(png.subarray(i+8,i+8+n));i+=n+12;
  }
  const pixels=inflateSync(Buffer.concat(chunks));
  assert.equal(pixels.length,(1+limits.width*3)*limits.height);
  assert.equal(frame.sha256,createHash('sha256').update(png).digest('hex'));
  return pixels;
}

test('a trusted deterministic game renders real RGB motion and a server-derived result without original assets',t=>{
  const c=fixture(t);
  const opened=c.use('stream.open',{...req,scenario:'B'}).session;
  assert.equal(opened.phase,'READY');assert.equal(opened.expiresAt-opened.openedAt,45_000);
  const s={sessionId:opened.id};
  assert.throws(()=>c.use('stream.frame',s,reviewer),code('STREAM_NOT_FOUND'));
  const initial=c.use('stream.frame',s);
  const first=assertFrame(initial.frame);assert.equal(initial.result,null);
  assert.equal(initial.frame.sequence,1);
  assert.throws(()=>c.use('stream.frame',s),code('STREAM_RATE_LIMIT'));
  assert.throws(()=>c.use('stream.input',{...s,action:'DIRECT',seq:2}),code('STREAM_INPUT_SEQUENCE'));
  assert.equal(c.use('stream.input',{...s,action:'DIRECT',seq:1}).session.phase,'ANIMATING');
  c.now+=600;
  assert.equal(c.use('stream.status',s).result,null);
  const mid=c.use('stream.frame',s);
  assert.equal(mid.frame.sequence,2);assert.notDeepEqual(first,assertFrame(mid.frame));
  c.now+=601;
  const finished=c.use('stream.frame',s);
  const {won,score,reason}=simulate({scenario:'B',seed:DEFAULT_SEED,action:'direct'});
  assert.deepEqual(finished.result,{won,score,reason});assert.equal(finished.result.reason,'blocked');
  assert.equal(finished.session.phase,'RESULT');
  assert.ok(!Object.hasOwn(finished,'trace')&&!Object.hasOwn(finished.result,'trace'));
  assert.equal(c.use('stream.input',{...s,action:'RESET',seq:2}).session.phase,'READY');
  assert.throws(()=>c.use('stream.input',{...s,action:'BANK',seq:3}),code('STREAM_RATE_LIMIT'));
  c.now+=125;
  c.use('stream.input',{...s,action:'BANK',seq:3});c.now+=1250;
  const bank=c.use('stream.frame',s);assert.equal(bank.result.reason,'docked');assert.equal(bank.result.won,true);
  assert.notDeepEqual(assertFrame(finished.frame),assertFrame(bank.frame));
  assert.equal(c.use('stream.close',s).session.phase,'CLOSED');
  assert.equal(c.use('stream.close',s).session.phase,'CLOSED');
  assert.equal(c.use('stream.frame',s).frame,null);
  assert.deepEqual(c.db.prepare('SELECT kind FROM stream_audit ORDER BY seq').all().map(r=>r.kind),['OPENED','INPUT','INPUT','INPUT','CLOSED']);
});

test('trusted-project and role gates are closed by default and rechecked against the current version and ownership',t=>{
  const c=fixture(t);
  assert.throws(()=>c.use('stream.open',req,outsider),code('STREAM_NOT_FOUND'));
  assert.throws(()=>c.use('stream.open',req,platformGuest),code('FORBIDDEN'));
  c.scope=false;
  assert.throws(()=>c.use('stream.open',req),code('STREAM_UNAVAILABLE'));
  c.scope=true;
  c.objects['project-a'].qualityStatus='RETRY_INFRA';
  assert.throws(()=>c.use('stream.open',req),code('STREAM_UNAVAILABLE'));
  c.objects['project-a'].qualityStatus='PASS';
  assert.throws(()=>c.use('stream.open',{...req,versionId:'old-version'}),code('STREAM_VERSION_MISMATCH'));
  const open=c.use('stream.open',req),s={sessionId:open.session.id};
  c.objects['project-a'].versionId='build-v2';
  const revoked=c.use('stream.frame',s);
  assert.equal(revoked.session.phase,'ACCESS_REVOKED');assert.equal(revoked.frame,null);
  c.objects['project-a'].versionId=versionId;
  const beforeTransfer=c.use('stream.open',req),other={sessionId:beforeTransfer.session.id};
  c.objects['project-a'].ownerEpoch=2;c.objects['project-a'].tenantId=outsider.tenantId;
  assert.throws(()=>c.use('stream.status',other,outsider),code('STREAM_NOT_FOUND'));
  assert.equal(c.use('stream.status',other).session.phase,'ACCESS_REVOKED');
});

test('session capacity, quota, and hard duration release slots without exposing other users',t=>{
  const c=fixture(t);
  const a=c.use('stream.open',req).session;
  assert.throws(()=>c.use('stream.open',req),code('STREAM_ACTIVE_EXISTS'));
  c.use('stream.open',req,reviewer);
  assert.throws(()=>c.use('stream.open',req,second),code('STREAM_CAPACITY'));
  const bReq={...req,projectId:'project-b'};
  c.use('stream.open',bReq,outsider);
  c.use('stream.open',bReq,{...outsider,userId:'reviewer-b',role:'reviewer'});
  const cOwner={...owner,tenantId:'studio-c'};
  assert.throws(()=>c.use('stream.open',{...req,projectId:'project-c'},cOwner),code('STREAM_CAPACITY'));
  c.now=a.expiresAt;
  assert.equal(c.use('stream.frame',{sessionId:a.id}).session.phase,'EXPIRED');
  c.use('stream.open',{...req,projectId:'project-c'},cOwner);
  for(let i=0;i<3;i++){
    const next=c.use('stream.open',req).session;
    c.use('stream.close',{sessionId:next.id});
  }
  assert.throws(()=>c.use('stream.open',req,second),code('STREAM_DAILY_LIMIT'));
  c.now+=24*60*60_000;
  assert.equal(c.use('stream.open',req,second).session.phase,'READY');
});
