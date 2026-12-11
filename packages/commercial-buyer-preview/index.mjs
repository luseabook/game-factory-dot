import { createHash,randomUUID } from 'node:crypto';
import { DEFAULT_SEED,simulate } from '../graybox/engine.mjs';
import { BLUEPRINT_RULESET_ID,legalBlueprintActions,simulateBlueprint,validateBlueprint } from '../blueprint-engine/index.mjs';
import { ANIMATION_MS,WIDTH,HEIGHT } from '../commercial-stream/frame.mjs';
import { CLIP_DURATION_MS,CLIP_FRAMES,buildLicensedClip,packAttestedPreviewClip,sanitizePreviewFrame } from './raster.mjs';

export const policy=Object.freeze({netMs:45_000,maxWallMs:5*60_000,queueMs:90_000,presenceMs:750,frameMs:42,inputMs:125,dailyStarts:5,maxGlobal:4,maxTenant:1});
export const actions=Object.freeze(['buyerpreview.publish_clip','buyerpreview.clip','buyerpreview.open','buyerpreview.attach','buyerpreview.status','buyerpreview.frame','buyerpreview.input','buyerpreview.pause','buyerpreview.close']);
const terminal=new Set(['COMPLETED','CANCELLED','FAILED','EXPIRED','REVOKED']);
const roles=new Set(['buyer','owner']);
const blueprintKernel='blueprint-h5-v1', builtInKernel='switchlane-v1';
const safe=id=>typeof id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(id);
const isHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const sha=x=>createHash('sha256').update(x).digest('hex');
const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
const digest=v=>sha(JSON.stringify(ordered(v)));
const sql=(ctx,s)=>ctx.db.prepare(s);
const fail=(ctx,c,m,s=409)=>ctx.fail(c,m,s);
const read=(ctx,id)=>sql(ctx,`SELECT s.*,b.binding_sha AS preview_binding_sha,b.inputs AS preview_inputs,
  b.shown_input_seq AS preview_shown_input_seq FROM buyer_preview_sessions s
  LEFT JOIN buyer_preview_blueprints b ON b.session_id=s.id WHERE s.id=?`).get(id);
const day=t=>new Date(t+8*60*60_000).toISOString().slice(0,10);

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS buyer_preview_clips(
      listing_id TEXT NOT NULL, version_id TEXT NOT NULL, build_sha TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      license_sha TEXT NOT NULL, clip_sha TEXT NOT NULL, pixels BLOB NOT NULL, created_at INTEGER NOT NULL, binding_sha TEXT,
      PRIMARY KEY(listing_id,version_id,build_sha,owner_epoch,license_sha)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS buyer_preview_clips_immutable_update BEFORE UPDATE ON buyer_preview_clips BEGIN SELECT RAISE(ABORT,'immutable clip'); END;
    CREATE TRIGGER IF NOT EXISTS buyer_preview_clips_immutable_delete BEFORE DELETE ON buyer_preview_clips BEGIN SELECT RAISE(ABORT,'immutable clip'); END;
    CREATE TABLE IF NOT EXISTS buyer_preview_sessions(
      id TEXT PRIMARY KEY, listing_id TEXT NOT NULL, version_id TEXT NOT NULL, build_sha TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0), license_sha TEXT NOT NULL, tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
      request_id TEXT NOT NULL, proof_ref TEXT NOT NULL, business_day TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('QUEUED','RUNNING','PAUSED','DRAINING','COMPLETED','CANCELLED','FAILED','EXPIRED','REVOKED')),
      quota TEXT NOT NULL CHECK(quota IN ('HELD','USED','REFUNDED')), queued_until INTEGER NOT NULL, wall_until INTEGER NOT NULL,
      created_at INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1, pool_id TEXT, attestation_sha TEXT,
      pool_expires_at INTEGER, drain_to TEXT, net_ms INTEGER NOT NULL DEFAULT 0 CHECK(net_ms BETWEEN 0 AND 45000),
      frame_seq INTEGER NOT NULL DEFAULT 0, input_seq INTEGER NOT NULL DEFAULT 0,
      last_frame_at INTEGER, last_attempt_at INTEGER, last_input_at INTEGER,
      action TEXT CHECK(action IN ('direct','bank')), action_net_at INTEGER,
      UNIQUE(tenant_id,user_id,request_id), CHECK((state IN ('RUNNING','DRAINING'))=(pool_id IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS buyer_preview_user_active ON buyer_preview_sessions(tenant_id,user_id)
      WHERE state IN ('QUEUED','RUNNING','PAUSED','DRAINING');
    CREATE INDEX IF NOT EXISTS buyer_preview_usage ON buyer_preview_sessions(tenant_id,business_day,quota);
    CREATE INDEX IF NOT EXISTS buyer_preview_capacity ON buyer_preview_sessions(pool_id,tenant_id) WHERE state IN ('RUNNING','DRAINING');
    CREATE TABLE IF NOT EXISTS buyer_preview_blueprints(
      session_id TEXT PRIMARY KEY REFERENCES buyer_preview_sessions(id),
      binding_sha TEXT NOT NULL, inputs TEXT NOT NULL CHECK(length(inputs)<=4096),
      shown_input_seq INTEGER, CHECK(shown_input_seq IS NULL OR shown_input_seq>=0)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS buyer_preview_blueprint_binding_immutable
      BEFORE UPDATE OF binding_sha,session_id ON buyer_preview_blueprints
      BEGIN SELECT RAISE(ABORT,'immutable buyer preview binding'); END;
    CREATE TABLE IF NOT EXISTS buyer_preview_audit(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, listing_id TEXT NOT NULL, session_id TEXT, version_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,event TEXT NOT NULL,at INTEGER NOT NULL,detail TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS buyer_preview_audit_immutable_update BEFORE UPDATE ON buyer_preview_audit BEGIN SELECT RAISE(ABORT,'append-only preview audit'); END;
    CREATE TRIGGER IF NOT EXISTS buyer_preview_audit_immutable_delete BEFORE DELETE ON buyer_preview_audit BEGIN SELECT RAISE(ABORT,'append-only preview audit'); END;
  `);
  if(!db.prepare('PRAGMA table_info(buyer_preview_clips)').all().some(x=>x.name==='binding_sha'))
    db.exec('ALTER TABLE buyer_preview_clips ADD COLUMN binding_sha TEXT');
}

function verifiedBlueprintBinding(x){
  const p=x.preview;
  if(!p||p.verified!==true||!safe(p.artifactId)||!isHash(p.artifactSha256)||!isHash(p.blueprintSha256)||
      p.rulesetId!==BLUEPRINT_RULESET_ID)return null;
  try{
    const blueprint=validateBlueprint(p.blueprint);
    if(digest(blueprint)!==p.blueprintSha256)return null;
    const pinned={kernel:blueprintKernel,listingId:x.listingId,sellerTenantId:x.sellerTenantId,versionId:x.versionId,
      buildSha256:x.buildSha256,ownerEpoch:x.ownerEpoch,licenseSha256:x.licenseSha256,
      artifactId:p.artifactId,artifactSha256:p.artifactSha256,blueprintSha256:p.blueprintSha256,rulesetId:p.rulesetId};
    return {blueprint,bindingSha256:digest(pinned),artifactId:p.artifactId,artifactSha256:p.artifactSha256,
      blueprintSha256:p.blueprintSha256,rulesetId:p.rulesetId};
  }catch{return null;}
}
function listing(ctx,listingId,purpose,proofRef=null){
  if(!safe(listingId))return null;
  const x=ctx.resolveBuyerPreview?.({listingId,purpose,proofRef,actor:purpose==='clip'?null:ctx.actor});
  if(!x||x.listingId!==listingId||x.state!=='ACTIVE'||![builtInKernel,blueprintKernel].includes(x.kernel)||x.licensed!==true||
      !isHash(x.licenseSha256)||!safe(x.sellerTenantId)||!safe(x.versionId)||!isHash(x.buildSha256)||
      !Number.isSafeInteger(x.ownerEpoch)||x.ownerEpoch<1)return null;
  if(purpose==='publish'&&(ctx.actor.role!=='owner'||ctx.actor.tenantId!==x.sellerTenantId))return null;
  if(purpose==='buyer'&&(!roles.has(ctx.actor.role)||ctx.actor.tenantId===x.sellerTenantId||x.eligible!==true))return null;
  if(x.kernel===builtInKernel)return {...x,privateBlueprint:null};
  // Trusted resolver verifies the signed artifact/promotion and live release.
  // Re-validate and pin its inert blueprint; no game code runs here.
  const privateBlueprint=verifiedBlueprintBinding(x);
  return privateBlueprint?{...x,privateBlueprint}:null;
}
function audit(ctx,r,event,detail={}){
  sql(ctx,'INSERT INTO buyer_preview_audit(listing_id,session_id,version_id,tenant_id,user_id,event,at,detail) VALUES(?,?,?,?,?,?,?,?)')
    .run(r.listing_id,r.id??null,r.version_id,r.tenant_id,r.user_id,event,ctx.now,JSON.stringify(detail));
}
const clipRow=(ctx,x)=>sql(ctx,'SELECT clip_sha,pixels,binding_sha FROM buyer_preview_clips WHERE listing_id=? AND version_id=? AND build_sha=? AND owner_epoch=? AND license_sha=?')
  .get(x.listingId,x.versionId,x.buildSha256,x.ownerEpoch,x.licenseSha256);
const clipBinding=x=>x.privateBlueprint?.bindingSha256??null;
function externalClip(ctx,x){
  const scope={listingId:x.listingId,artifactSha256:x.privateBlueprint.artifactSha256,buildSha256:x.buildSha256,
    versionId:x.versionId,ownerEpoch:x.ownerEpoch,licenseSha256:x.licenseSha256};
  try{
    const proven=ctx.resolveBuyerPreviewClip?.(scope);
    if(!proven||proven.verified!==true||!Object.keys(scope).every(k=>proven[k]===scope[k])||
      proven.durationMs!==CLIP_DURATION_MS||proven.width!==WIDTH||proven.height!==HEIGHT||
      !Array.isArray(proven.frames)||proven.frames.length!==CLIP_FRAMES)return null;
    let size=0;const frames=[];
    for(const item of proven.frames){
      if(!item||!(item.bytes instanceof Uint8Array)||item.bytes.length>256*1024||
        !isHash(item.sha256)||sha(item.bytes)!==item.sha256)return null;
      size+=item.bytes.length;if(size>8*1024*1024)return null;
      frames.push(item.bytes);
    }
    return packAttestedPreviewClip(frames);
  }catch{return null;}
}
function publish(ctx,b){
  if(!safe(b.listingId)||!safe(b.licenseRef))fail(ctx,'BAD_INPUT','Listing and licensed public-preview proof are required',422);
  const x=listing(ctx,b.listingId,'publish',b.licenseRef);
  if(!x)fail(ctx,'BUYER_PREVIEW_UNAVAILABLE','No licensed public preview exists for this listing and owner',403);
  const old=clipRow(ctx,x);
  if(old){
    if(old.binding_sha!==clipBinding(x)||sha(old.pixels)!==old.clip_sha)
      fail(ctx,'BUYER_CLIP_BINDING_CHANGED','Stored clip no longer matches the current artifact',409);
    return {published:true,sha256:old.clip_sha,durationMs:CLIP_DURATION_MS};
  }
  const bytes=x.kernel===builtInKernel?buildLicensedClip():externalClip(ctx,x);
  if(!bytes)fail(ctx,'BUYER_CLIP_ATTESTATION_REQUIRED','This build has no attested public raster clip',409);
  const digest=sha(bytes);
  audit(ctx,{listing_id:x.listingId,version_id:x.versionId,tenant_id:ctx.actor.tenantId,user_id:ctx.actor.userId},'CLIP_PUBLISHED',{sha256:digest,licenseSha256:x.licenseSha256,durationMs:CLIP_DURATION_MS});
  sql(ctx,`INSERT INTO buyer_preview_clips(listing_id,version_id,build_sha,owner_epoch,license_sha,clip_sha,pixels,created_at,binding_sha)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(x.listingId,x.versionId,x.buildSha256,x.ownerEpoch,x.licenseSha256,digest,bytes,ctx.now,clipBinding(x));
  return {published:true,sha256:digest,durationMs:CLIP_DURATION_MS};
}
function clip(ctx,b){
  const x=listing(ctx,b.listingId,'clip');
  if(!x)fail(ctx,'NOT_FOUND','Public clip is not available',404);
  const row=clipRow(ctx,x);
  if(!row||row.binding_sha!==clipBinding(x)||sha(row.pixels)!==row.clip_sha)fail(ctx,'NOT_FOUND','Public clip is not available',404);
  return {clip:{mimeType:'image/apng',encoding:'base64',data:Buffer.from(row.pixels).toString('base64'),sha256:row.clip_sha,width:WIDTH,height:HEIGHT,durationMs:CLIP_DURATION_MS,frames:CLIP_FRAMES}};
}
function matches(s,x){
  return x&&s.version_id===x.versionId&&s.owner_epoch===x.ownerEpoch&&s.build_sha===x.buildSha256&&s.license_sha===x.licenseSha256&&
    (x.kernel===blueprintKernel?s.preview_binding_sha===x.privateBlueprint.bindingSha256:!s.preview_binding_sha);
}
function blueprintState(s,x){
  if(x?.kernel!==blueprintKernel||!s.preview_binding_sha)return null;
  try {
    const inputs=JSON.parse(s.preview_inputs);
    const model=x.privateBlueprint.blueprint;
    return {inputs,state:simulateBlueprint(model,{seed:model.seed,inputs})};
  }catch{return null;}
}
function owned(ctx,b){
  if(!ctx.actor||!safe(ctx.actor.tenantId)||!safe(ctx.actor.userId))fail(ctx,'FORBIDDEN','Authenticated actor is required',403);
  if(!safe(b.sessionId))fail(ctx,'BAD_INPUT','A private preview session is required',422);
  const s=read(ctx,b.sessionId);
  if(!s||s.tenant_id!==ctx.actor.tenantId||s.user_id!==ctx.actor.userId)fail(ctx,'NOT_FOUND','Private preview session is not available',404);
  return s;
}
function billRefund(ctx,s,reason){
  if(sql(ctx,"UPDATE buyer_preview_sessions SET quota='REFUNDED' WHERE id=? AND quota<>'REFUNDED'").run(s.id).changes===1)
    audit(ctx,s,'QUOTA_REFUNDED',{businessDay:s.business_day,reason});
}
function finalize(ctx,s){
  if(s.state!=='DRAINING')return s;
  if(ctx.confirmBuyerCleanup?.({poolId:s.pool_id,attestationSha256:s.attestation_sha,sessionId:s.id,generation:s.generation})!==true)return s;
  sql(ctx,"UPDATE buyer_preview_sessions SET state=drain_to,pool_id=NULL,attestation_sha=NULL,pool_expires_at=NULL,drain_to=NULL,last_frame_at=NULL,last_attempt_at=NULL WHERE id=? AND state='DRAINING'").run(s.id);
  audit(ctx,s,'POOL_CLEANED',{next:s.drain_to});return read(ctx,s.id);
}
function stop(ctx,s,next,reason,refund=false){
  if(terminal.has(s.state))return s;
  if(s.state==='DRAINING'){
    if(next==='CANCELLED'&&s.drain_to==='PAUSED'){
      sql(ctx,"UPDATE buyer_preview_sessions SET drain_to='CANCELLED' WHERE id=? AND state='DRAINING'").run(s.id);
      audit(ctx,s,'CANCELLED',{reason,requiresCleanup:true});
      return finalize(ctx,read(ctx,s.id));
    }
    return finalize(ctx,s);
  }
  if(refund)billRefund(ctx,s,reason);
  sql(ctx,'UPDATE buyer_preview_sessions SET state=?,drain_to=?,generation=generation+1,last_frame_at=NULL,last_attempt_at=NULL WHERE id=?')
    .run(s.pool_id?'DRAINING':next,s.pool_id?next:null,s.id);
  audit(ctx,s,next,{reason,requiresCleanup:!!s.pool_id});
  return finalize(ctx,read(ctx,s.id));
}
function advanceTime(ctx,s){
  if(s.state==='DRAINING'){
    const clean=finalize(ctx,s);
    if(clean.state!=='DRAINING')return advanceTime(ctx,clean);
    return clean;
  }
  if(terminal.has(s.state))return s;
  if(ctx.now>=s.wall_until)return stop(ctx,s,'EXPIRED','WALL_LIMIT',s.quota==='HELD');
  if(s.state==='QUEUED'&&ctx.now>=s.queued_until)return stop(ctx,s,'EXPIRED','QUEUE_LIMIT',true);
  if(s.state==='RUNNING'&&ctx.now>=s.pool_expires_at)return stop(ctx,s,'FAILED','ATTESTED_POOL_EXPIRED',true);
  return s;
}
function sweep(ctx){
  for(const s of sql(ctx,"SELECT * FROM buyer_preview_sessions WHERE state='DRAINING' OR (state NOT IN ('COMPLETED','CANCELLED','FAILED','EXPIRED','REVOKED') AND (wall_until<=? OR (state='QUEUED' AND queued_until<=?) OR (state='RUNNING' AND pool_expires_at<=?))) ORDER BY created_at LIMIT 64").all(ctx.now,ctx.now,ctx.now))advanceTime(ctx,s);
}
const getListing=(ctx,s)=>listing(ctx,s.listing_id,'buyer',s.proof_ref);
function access(ctx,b){
  let s=advanceTime(ctx,owned(ctx,b));
  const x=terminal.has(s.state)||s.state==='DRAINING'?null:getListing(ctx,s);
  if(!terminal.has(s.state)&&s.state!=='DRAINING'&&!matches(s,x))s=stop(ctx,s,'REVOKED','LISTING_OR_ACCESS_CHANGED',s.quota==='HELD');
  else if(!terminal.has(s.state)&&s.state!=='DRAINING'&&s.preview_binding_sha&&!blueprintState(s,x))
    s=stop(ctx,s,'FAILED','PREVIEW_RULE_STATE_INVALID',true);
  return {s,x};
}
function pool(ctx,s,x){
  if(!x)return null;
  const listing={listingId:x.listingId,sellerTenantId:x.sellerTenantId,versionId:x.versionId,buildSha256:x.buildSha256,
    ownerEpoch:x.ownerEpoch,state:x.state,licensed:x.licensed,licenseSha256:x.licenseSha256,kernel:x.kernel};
  const v=ctx.resolveBuyerPool?.({listing,sessionId:s.id,actor:ctx.actor,poolId:s.pool_id??undefined,attestationSha256:s.attestation_sha??undefined});
  if(!v||v.healthy!==true||v.dedicated!==true||v.isolated!==true||!safe(v.poolId)||!isHash(v.attestationSha256)||!Number.isSafeInteger(v.expiresAt)||v.expiresAt<=ctx.now||!Number.isInteger(v.capacity)||v.capacity<1||v.capacity>policy.maxGlobal)return null;
  if(s.pool_id&&(v.poolId!==s.pool_id||v.attestationSha256!==s.attestation_sha))return null;
  return v;
}
function publicSession(s,x){
  if(s.preview_binding_sha){
    const play=s.state==='RUNNING'?blueprintState(s,x):null;
    const shown=!!play&&s.last_frame_at!==null&&s.preview_shown_input_seq===s.input_seq;
    const phase=s.state!=='RUNNING'?s.state:shown&&play.state.completed?'RESULT':!shown?'WAITING_FRAME':
      (play.inputs.length?'PLAYING':'READY');
    const inputActions=shown?['RESET',...legalBlueprintActions(x.privateBlueprint.blueprint,play.state).map(a=>a.toUpperCase())]:[];
    return {id:s.id,listingId:s.listing_id,phase,quota:s.quota,netElapsedMs:s.net_ms,netRemainingMs:policy.netMs-s.net_ms,
      wallDeadline:s.wall_until,latestInputSeq:s.input_seq,inputActions};
  }
  const phase=s.state!=='RUNNING'?s.state:s.action===null?'READY':s.net_ms-s.action_net_at<ANIMATION_MS?'ANIMATING':'RESULT';
  return {id:s.id,listingId:s.listing_id,phase,quota:s.quota,netElapsedMs:s.net_ms,netRemainingMs:policy.netMs-s.net_ms,wallDeadline:s.wall_until,latestInputSeq:s.input_seq};
}
function result(s,phase,x){
  if(phase!=='RESULT')return null;
  if(s.preview_binding_sha){
    const play=blueprintState(s,x), state=play?.state;
    if(!state?.completed)return null;
    return {won:state.won,score:state.score,reason:state.outcome};
  }
  const {won,score,reason}=simulate({scenario:'A',seed:DEFAULT_SEED,action:s.action});return {won,score,reason};
}
function packet(s,more={},x=null){const session=publicSession(s,x);return {session,result:result(s,session.phase,x),...more};}
function open(ctx,b){
  if(!safe(b.listingId)||!safe(b.requestId)||!safe(b.proofRef))fail(ctx,'BAD_INPUT','Listing, stable preview key and verified buyer proof are required',422);
  const x=listing(ctx,b.listingId,'buyer',b.proofRef);
  if(!x)fail(ctx,'BUYER_PREVIEW_UNAVAILABLE','Authenticated buyer is not entitled to this preview',403);
  sweep(ctx);
  const prior=sql(ctx,'SELECT id FROM buyer_preview_sessions WHERE tenant_id=? AND user_id=? AND request_id=?').get(ctx.actor.tenantId,ctx.actor.userId,b.requestId);
  if(prior){
    const current=read(ctx,prior.id);
    if(!matches(current,x)||current.listing_id!==b.listingId||current.proof_ref!==b.proofRef)fail(ctx,'BUYER_PREVIEW_CONFLICT','Preview key was already used for another scope');
    return packet(current,{},x);
  }
  const active=sql(ctx,"SELECT id FROM buyer_preview_sessions WHERE tenant_id=? AND user_id=? AND state IN ('QUEUED','RUNNING','PAUSED','DRAINING')").get(ctx.actor.tenantId,ctx.actor.userId);
  if(active)fail(ctx,'BUYER_PREVIEW_ACTIVE','Close the existing private preview first');
  const originalDay=day(ctx.now);
  const {n}=sql(ctx,"SELECT count(*) n FROM buyer_preview_sessions WHERE tenant_id=? AND business_day=? AND quota<>'REFUNDED'").get(ctx.actor.tenantId,originalDay);
  if(n>=policy.dailyStarts)fail(ctx,'BUYER_PREVIEW_QUOTA','Daily preview capacity has been used',429);
  const id=randomUUID();
  sql(ctx,`INSERT INTO buyer_preview_sessions(id,listing_id,version_id,build_sha,owner_epoch,license_sha,tenant_id,user_id,request_id,proof_ref,business_day,state,quota,queued_until,wall_until,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'QUEUED','HELD',?,?,?)`).run(id,x.listingId,x.versionId,x.buildSha256,x.ownerEpoch,x.licenseSha256,ctx.actor.tenantId,ctx.actor.userId,b.requestId,b.proofRef,originalDay,ctx.now+policy.queueMs,ctx.now+policy.maxWallMs,ctx.now);
  if(x.privateBlueprint)sql(ctx,'INSERT INTO buyer_preview_blueprints(session_id,binding_sha,inputs) VALUES(?,?,?)')
    .run(id,x.privateBlueprint.bindingSha256,'[]');
  const s=read(ctx,id);audit(ctx,s,'QUOTA_HELD',{businessDay:originalDay});return packet(s,{},x);
}
function attach(ctx,b){
  sweep(ctx);
  const {s,x}=access(ctx,b);
  if(!['QUEUED','PAUSED'].includes(s.state))return packet(s,{},x);
  const p=pool(ctx,s,x);
  if(!p||typeof ctx.resolveIsolatedBuyerFrame!=='function'||typeof ctx.confirmBuyerCleanup!=='function')return packet(s,{availability:'WAITING_ATTESTED_POOL'},x);
  const n=(condition='',...args)=>sql(ctx,"SELECT count(*) n FROM buyer_preview_sessions WHERE state IN ('RUNNING','DRAINING') "+condition).get(...args).n;
  if(n()>=policy.maxGlobal||n('AND pool_id=?',p.poolId)>=p.capacity||n('AND tenant_id=?',s.tenant_id)>=policy.maxTenant)return packet(s,{availability:'WAITING_CAPACITY'},x);
  sql(ctx,"UPDATE buyer_preview_sessions SET state='RUNNING',quota='USED',generation=generation+1,pool_id=?,attestation_sha=?,pool_expires_at=?,last_frame_at=NULL,last_attempt_at=NULL WHERE id=?")
    .run(p.poolId,p.attestationSha256,Math.min(p.expiresAt,s.wall_until),s.id);
  audit(ctx,s,'POOL_ADMITTED',{poolId:p.poolId,attestationSha256:p.attestationSha256});return packet(read(ctx,s.id),{},x);
}

function request(s,x){
  if(s.preview_binding_sha){
    const play=blueprintState(s,x);
    if(!play)return null;
    const p=x.privateBlueprint;
    const payload={kernel:blueprintKernel,sessionId:s.id,listingId:s.listing_id,poolId:s.pool_id,
      attestationSha256:s.attestation_sha,scopeSha256:digest([s.tenant_id,s.user_id,s.id]),versionId:s.version_id,
      buildSha256:s.build_sha,ownerEpoch:s.owner_epoch,generation:s.generation,frameSequence:s.frame_seq+1,
      previewBindingSha256:p.bindingSha256,artifactId:p.artifactId,artifactSha256:p.artifactSha256,
      blueprintSha256:p.blueprintSha256,rulesetId:p.rulesetId,seed:p.blueprint.seed,
      inputs:play.inputs,inputSequence:s.input_seq,playStateSha256:digest(play.state),
      netElapsedMs:s.net_ms,remainingRatio:(policy.netMs-s.net_ms)/policy.netMs};
    return {...payload,requestSha256:digest(payload)};
  }
  const payload={sessionId:s.id,listingId:s.listing_id,poolId:s.pool_id,attestationSha256:s.attestation_sha,
    versionId:s.version_id,buildSha256:s.build_sha,ownerEpoch:s.owner_epoch,generation:s.generation,frameSequence:s.frame_seq+1,
    scenario:'A',seed:DEFAULT_SEED,action:s.action,elapsedMs:s.action_net_at===null?null:s.net_ms-s.action_net_at,netElapsedMs:s.net_ms,remainingRatio:(policy.netMs-s.net_ms)/policy.netMs};
  return {...payload,requestSha256:sha(JSON.stringify(payload))};
}
/** Trusted broker only: unchanged until a frame or input commits. Do not expose this through the buyer API. */
export function prepareBuyerFrame(ctx,b){
  const s=owned(ctx,b);
  if(s.state!=='RUNNING'||s.wall_until<=ctx.now||s.pool_expires_at<=ctx.now||(s.last_attempt_at!==null&&ctx.now-s.last_attempt_at<policy.frameMs))return null;
  const x=getListing(ctx,s);
  return matches(s,x)&&pool(ctx,s,x)?request(s,x):null;
}

/** Trusted broker only. This binding can be signed by the worker after it confirms teardown. */
export function prepareBuyerCleanup(ctx,b){
  const s=owned(ctx,b);
  if(s.state!=='DRAINING')return null;
  const payload={sessionId:s.id,poolId:s.pool_id,generation:s.generation,attestationSha256:s.attestation_sha,versionId:s.version_id,buildSha256:s.build_sha,ownerEpoch:s.owner_epoch};
  return {...payload,requestSha256:sha(JSON.stringify(payload))};
}
function frame(ctx,b){
  const {s,x}=access(ctx,b);
  if(s.state!=='RUNNING')return packet(s,{frame:null},x);
  if(!pool(ctx,s,x))return packet(stop(ctx,s,'FAILED','ISOLATION_ATTESTATION_LOST',true),{frame:null});
  if(s.last_attempt_at!==null&&ctx.now-s.last_attempt_at<policy.frameMs)fail(ctx,'BUYER_PREVIEW_RATE_LIMIT','Preview frame requests are paced',429);
  sql(ctx,'UPDATE buyer_preview_sessions SET last_attempt_at=? WHERE id=?').run(ctx.now,s.id);
  const expected=request(s,x);
  if(!expected)return packet(stop(ctx,s,'FAILED','PREVIEW_RULE_STATE_INVALID',true),{frame:null});
  let response;
  try{response=ctx.resolveIsolatedBuyerFrame?.(expected);}catch{return packet(read(ctx,s.id),{frame:null,availability:'WAITING_FRAME'},x);}
  if(!response||response.status==='PENDING'||response.requestSha256!==expected.requestSha256)
    return packet(read(ctx,s.id),{frame:null,availability:'WAITING_FRAME'},x);
  if(response.status==='TECHNICAL_FAILURE')return packet(stop(ctx,s,'FAILED','ATTESTED_WORKER_FAILURE',true),{frame:null});
  let png;
  try{
    if(response.status!=='VERIFIED'||!(response.bytes instanceof Uint8Array)||response.bytes.length>256*1024||!isHash(response.sha256)||sha(response.bytes)!==response.sha256)throw Error('frame verification');
    png=sanitizePreviewFrame(response.bytes);
  }catch{return packet(stop(ctx,s,'FAILED','UNSAFE_OR_INVALID_RASTER',true),{frame:null});}
  const gap=s.last_frame_at===null?0:ctx.now-s.last_frame_at;
  const net=Math.min(policy.netMs,s.net_ms+(gap>0&&gap<=policy.presenceMs?gap:0));
  sql(ctx,'UPDATE buyer_preview_sessions SET net_ms=?,last_frame_at=?,frame_seq=frame_seq+1 WHERE id=?').run(net,ctx.now,s.id);
  if(s.preview_binding_sha)sql(ctx,'UPDATE buyer_preview_blueprints SET shown_input_seq=? WHERE session_id=?').run(s.input_seq,s.id);
  const current=read(ctx,s.id);
  if(net===policy.netMs)return packet(stop(ctx,current,'COMPLETED','NET_LIMIT'),{frame:null});
  const decoded={mimeType:'image/png',encoding:'base64',data:png.toString('base64'),width:WIDTH,height:HEIGHT,sha256:sha(png),
    sequence:current.frame_seq,at:ctx.now,shownNetMs:s.net_ms};
  if(s.preview_binding_sha)return packet(current,{frame:decoded},x);
  // A returned image and its result describe the same proven net-play tick.
  const displayed=publicSession(s),live=publicSession(current);
  return {session:{...live,phase:displayed.phase},result:result(s,displayed.phase),frame:decoded};
}
function input(ctx,b){
  if(!Number.isSafeInteger(b.seq)||b.seq<1||typeof b.action!=='string'||!/^[A-Z]{2,12}$/.test(b.action))
    fail(ctx,'BAD_INPUT','Input must be a normalized action with a sequence',422);
  const {s,x}=access(ctx,b);
  if(s.state!=='RUNNING')return packet(s,{},x);
  if(!pool(ctx,s,x))return packet(stop(ctx,s,'FAILED','ISOLATION_ATTESTATION_LOST',true));
  if(s.last_frame_at===null||ctx.now-s.last_frame_at>policy.presenceMs)fail(ctx,'BUYER_PREVIEW_NOT_CONNECTED','Connect the current private raster before sending input');
  if(b.seq!==s.input_seq+1)fail(ctx,'BUYER_PREVIEW_SEQUENCE','Use the next input sequence');
  if(s.last_input_at!==null&&ctx.now-s.last_input_at<policy.inputMs)fail(ctx,'BUYER_PREVIEW_RATE_LIMIT','Preview inputs are rate limited',429);
  if(s.preview_binding_sha){
    if(s.preview_shown_input_seq!==s.input_seq)fail(ctx,'BUYER_PREVIEW_NOT_CONNECTED','Wait for the verified current private frame');
    const play=blueprintState(s,x), bp=x.privateBlueprint.blueprint, command=b.action.toLowerCase();
    if(!play)fail(ctx,'BUYER_PREVIEW_STATE','The preview input state is unavailable');
    if(b.action!=='RESET'&&!legalBlueprintActions(bp,play.state).includes(command))
      fail(ctx,'BAD_INPUT','Input is not legal for this family and current state',422);
    const inputs=b.action==='RESET'?[]:[...play.inputs,command];
    // Re-evaluate the bounded, trusted rules before persisting the action.
    try{simulateBlueprint(bp,{seed:bp.seed,inputs});}
    catch{fail(ctx,'BAD_INPUT','Input does not belong to a valid replay',422);}
    sql(ctx,'UPDATE buyer_preview_blueprints SET inputs=?,shown_input_seq=NULL WHERE session_id=?').run(JSON.stringify(inputs),s.id);
    sql(ctx,'UPDATE buyer_preview_sessions SET input_seq=?,generation=generation+1,last_input_at=? WHERE id=?').run(b.seq,ctx.now,s.id);
    audit(ctx,s,'NORMALIZED_INPUT',{seq:b.seq,action:b.action});return packet(read(ctx,s.id),{},x);
  }
  if(!['DIRECT','BANK','RESET'].includes(b.action))fail(ctx,'BAD_INPUT','Input is not legal for this family and current state',422);
  if(b.action!=='RESET'&&s.action)fail(ctx,'BUYER_PREVIEW_ROUND_BUSY','Reset before starting a new round');
  const next=b.action==='RESET'?null:b.action.toLowerCase();
  sql(ctx,'UPDATE buyer_preview_sessions SET input_seq=?,generation=generation+1,last_input_at=?,action=?,action_net_at=? WHERE id=?').run(b.seq,ctx.now,next,next===null?null:s.net_ms,s.id);
  audit(ctx,s,'NORMALIZED_INPUT',{seq:b.seq,action:b.action});return packet(read(ctx,s.id));
}

/** All mutating calls execute inside the caller's single SQLite transaction. */
export function handle(ctx,action,b={}){
  if(!Number.isSafeInteger(ctx.now)||ctx.now<0||ctx.now>8_639_999_900_000_000||!b||typeof b!=='object'||Array.isArray(b))fail(ctx,'BAD_INPUT','Invalid scoped preview request',422);
  if(action==='buyerpreview.clip')return clip(ctx,b);
  if(!ctx.actor||!safe(ctx.actor.tenantId)||!safe(ctx.actor.userId))fail(ctx,'FORBIDDEN','Authenticated actor is required',403);
  switch(action){
    case 'buyerpreview.publish_clip':return publish(ctx,b);
    case 'buyerpreview.open':return open(ctx,b);
    case 'buyerpreview.attach':return attach(ctx,b);
    case 'buyerpreview.status':{
      const {s,x}=access(ctx,b);return packet(s,{},x);
    }
    case 'buyerpreview.frame':return frame(ctx,b);
    case 'buyerpreview.input':return input(ctx,b);
    case 'buyerpreview.pause':{
      const {s,x}=access(ctx,b);return packet(s.state==='RUNNING'?stop(ctx,s,'PAUSED','ACTOR_PAUSED'):s,{},x);
    }
    case 'buyerpreview.close':{
      const {s}=access(ctx,b);return packet(stop(ctx,s,'CANCELLED','ACTOR_CLOSED',s.quota==='HELD'));
    }
    default:fail(ctx,'NOT_FOUND','Unknown buyer preview operation',404);
  }
}
