import { createHash,randomUUID } from 'node:crypto';
import { DEFAULT_SEED,simulate } from '../graybox/engine.mjs';
import { ANIMATION_MS,WIDTH,HEIGHT,renderFrame } from './frame.mjs';

export const limits=Object.freeze({durationMs:45_000,framesPerSecond:24,inputIntervalMs:125,globalSessions:4,tenantSessions:2,userSessions:1,dailyStarts:5,width:WIDTH,height:HEIGHT});
export const actions=Object.freeze(['stream.open','stream.input','stream.frame','stream.status','stream.close']);
const MAX_CLOCK=8_640_000_000_000_000-86_400_000;
const MIN_FRAME_MS=Math.ceil(1000/limits.framesPerSecond);
const choices=new Set(['DIRECT','BANK','RESET']);
const roles=new Set(['owner','operator','reviewer']);
const allowedStates=new Set(['WAITING_PLAYTEST','APPROVED_SELF','APPROVED_LISTING']);
const sha=s=>typeof s==='string'&&/^[0-9a-f]{64}$/u.test(s);
const id=s=>typeof s==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(s);
const fail=(ctx,code,message,status=409)=>ctx.fail(code,message,status);
const sql=(ctx,text)=>ctx.db.prepare(text);
const get=(ctx,key)=>sql(ctx,'SELECT * FROM stream_sessions WHERE id=?').get(key);

export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS stream_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version_id TEXT NOT NULL, build_sha TEXT NOT NULL CHECK(length(build_sha)=64),
      tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL CHECK(owner_epoch>0),
      business_day TEXT NOT NULL, scenario TEXT NOT NULL CHECK(scenario IN ('A','B')),
      state TEXT NOT NULL CHECK(state IN ('OPEN','CLOSED','EXPIRED','ACCESS_REVOKED')),
      opened_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, closed_at INTEGER,
      input_seq INTEGER NOT NULL DEFAULT 0, last_input_at INTEGER, last_frame_at INTEGER, frame_seq INTEGER NOT NULL DEFAULT 0,
      action TEXT CHECK(action IN ('direct','bank')), move_started_at INTEGER,
      CHECK(expires_at>opened_at), CHECK((state='OPEN')=(closed_at IS NULL)), CHECK((action IS NULL)=(move_started_at IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS stream_open_pool ON stream_sessions(state,expires_at,tenant_id,user_id);
    CREATE INDEX IF NOT EXISTS stream_daily_started ON stream_sessions(tenant_id,business_day);
    CREATE UNIQUE INDEX IF NOT EXISTS stream_one_user_open ON stream_sessions(tenant_id,user_id) WHERE state='OPEN';
    CREATE TABLE IF NOT EXISTS stream_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES stream_sessions(id), tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL, version_id TEXT NOT NULL, build_sha TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      user_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS stream_audit_immutable_update BEFORE UPDATE ON stream_audit BEGIN SELECT RAISE(ABORT,'append-only stream audit'); END;
    CREATE TRIGGER IF NOT EXISTS stream_audit_immutable_delete BEFORE DELETE ON stream_audit BEGIN SELECT RAISE(ABORT,'append-only stream audit'); END;
  `);
}

function timeoutDay(now){ return new Date(now+8*60*60_000).toISOString().slice(0,10); }
function audit(ctx,s,kind,detail={}){
  sql(ctx,'INSERT INTO stream_audit(session_id,tenant_id,project_id,version_id,build_sha,owner_epoch,user_id,kind,at,detail) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(s.id,s.tenant_id,s.project_id,s.version_id,s.build_sha,s.owner_epoch,s.user_id,kind,ctx.now,JSON.stringify(detail));
}
function closeSession(ctx,s,reason){
  if(s.state!=='OPEN')return s;
  if(sql(ctx,'UPDATE stream_sessions SET state=?,closed_at=? WHERE id=? AND state=?').run(reason,ctx.now,s.id,'OPEN').changes!==1)
    fail(ctx,'STREAM_CONFLICT','Preview state changed; refresh the session');
  audit(ctx,s,reason);
  return get(ctx,s.id);
}
function expire(ctx){
  for(const s of sql(ctx,"SELECT * FROM stream_sessions WHERE state='OPEN' AND expires_at<=?").all(ctx.now))closeSession(ctx,s,'EXPIRED');
}
function projectAuthorized(ctx,p,projectId){
  return p?.id===projectId&&p.tenantId===ctx.actor.tenantId&&id(p.versionId)&&sha(p.buildSha256)
    &&Number.isSafeInteger(p.ownerEpoch)&&p.ownerEpoch>0&&p.qualityStatus==='PASS'&&allowedStates.has(p.state)&&roles.has(ctx.actor.role)
    &&typeof ctx.verifyStreamProject==='function'&&ctx.verifyStreamProject(p,ctx.actor)===true;
}
function sessionAccess(ctx,sessionId){
  if(!id(sessionId))fail(ctx,'BAD_INPUT','Explicit preview session is required',422);
  let current=get(ctx,sessionId);
  if(!current||current.tenant_id!==ctx.actor.tenantId||current.user_id!==ctx.actor.userId)fail(ctx,'STREAM_NOT_FOUND','Preview session is not available',404);
  if(current.state==='OPEN'){
    if(current.expires_at<=ctx.now) return closeSession(ctx,current,'EXPIRED');
    const p=ctx.resolveProject?.(current.project_id);
    if(!projectAuthorized(ctx,p,current.project_id)||p.ownerEpoch!==current.owner_epoch||p.versionId!==current.version_id||p.buildSha256!==current.build_sha)
      current=closeSession(ctx,current,'ACCESS_REVOKED');
  }
  return current;
}
function view(s,now){
  const phase=s.state!=='OPEN'?s.state:s.action===null?'READY':now<s.move_started_at+ANIMATION_MS?'ANIMATING':'RESULT';
  return {id:s.id,projectId:s.project_id,versionId:s.version_id,buildSha256:s.build_sha,scenario:s.scenario,
    phase,openedAt:s.opened_at,expiresAt:s.expires_at,latestInputSeq:s.input_seq};
}
const play=s=>s.action?simulate({scenario:s.scenario,seed:DEFAULT_SEED,action:s.action}):null;
function result(session,outcome){
  return session.phase==='RESULT'&&outcome?{won:outcome.won,score:outcome.score,reason:outcome.reason}:null;
}

function open(ctx,b){
  if(!id(b.projectId)||!sha(b.buildSha256)||(b.versionId!==undefined&&!id(b.versionId))||!['A','B'].includes(b.scenario??'A'))
    fail(ctx,'BAD_INPUT','Project, build and a supported preview scenario are required',422);
  if(!roles.has(ctx.actor.role))fail(ctx,'FORBIDDEN','This role does not have access to internal preview',403);
  const p=ctx.resolveProject?.(b.projectId);
  if(!p||p.tenantId!==ctx.actor.tenantId)fail(ctx,'STREAM_NOT_FOUND','Project is not available',404);
  if(p.buildSha256!==b.buildSha256||(b.versionId!==undefined&&p.versionId!==b.versionId))fail(ctx,'STREAM_VERSION_MISMATCH','Select the current verified version and build');
  if(!projectAuthorized(ctx,p,b.projectId))fail(ctx,'STREAM_UNAVAILABLE','No trusted renderer is enabled for this production build',403);
  expire(ctx);
  const count=(predicate='',...bind)=>Number(sql(ctx,"SELECT count(*) n FROM stream_sessions WHERE state='OPEN' "+predicate).get(...bind).n);
  if(count('AND tenant_id=? AND user_id=?',ctx.actor.tenantId,ctx.actor.userId)>=limits.userSessions)
    fail(ctx,'STREAM_ACTIVE_EXISTS','Close the current preview before opening another');
  if(count()>=limits.globalSessions||count('AND tenant_id=?',ctx.actor.tenantId)>=limits.tenantSessions)
    fail(ctx,'STREAM_CAPACITY','No isolated staging preview slot is available',429);
  const businessDay=timeoutDay(ctx.now);
  if(Number(sql(ctx,'SELECT count(*) n FROM stream_sessions WHERE tenant_id=? AND business_day=?').get(ctx.actor.tenantId,businessDay).n)>=limits.dailyStarts)
    fail(ctx,'STREAM_DAILY_LIMIT','Daily staging preview quota reached',429);
  const key=randomUUID();
  sql(ctx,'INSERT INTO stream_sessions(id,project_id,version_id,build_sha,tenant_id,user_id,owner_epoch,business_day,scenario,state,opened_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(key,p.id,p.versionId,p.buildSha256,p.tenantId,ctx.actor.userId,p.ownerEpoch,businessDay,b.scenario??'A','OPEN',ctx.now,ctx.now+limits.durationMs);
  const s=get(ctx,key);audit(ctx,s,'OPENED',{scenario:s.scenario,expiresAt:s.expires_at});
  return {session:view(s,ctx.now)};
}

function input(ctx,b){
  if(!Number.isSafeInteger(b.seq)||b.seq<1||!choices.has(b.action))fail(ctx,'BAD_INPUT','Send the next input sequence and one normalized action',422);
  let s=sessionAccess(ctx,b.sessionId);
  if(s.state!=='OPEN')return {session:view(s,ctx.now),result:null};
  if(b.seq!==s.input_seq+1)fail(ctx,'STREAM_INPUT_SEQUENCE','Input must be the next session sequence');
  if(s.last_input_at!==null&&ctx.now-s.last_input_at<limits.inputIntervalMs)fail(ctx,'STREAM_RATE_LIMIT','Preview input is rate limited',429);
  const phase=view(s,ctx.now).phase;
  if(b.action!=='RESET'&&phase!=='READY')fail(ctx,'STREAM_ROUND_BUSY','Reset after this round before launching again');
  const action=b.action==='RESET'?null:b.action.toLowerCase();
  const {changes}=sql(ctx,"UPDATE stream_sessions SET input_seq=?,last_input_at=?,action=?,move_started_at=? WHERE id=? AND state='OPEN' AND input_seq=?")
    .run(b.seq,ctx.now,action,action===null?null:ctx.now,s.id,s.input_seq);
  if(changes!==1)fail(ctx,'STREAM_CONFLICT','Preview input is no longer current');
  s=get(ctx,s.id);audit(ctx,s,'INPUT',{seq:b.seq,action:b.action});
  return {session:view(s,ctx.now),result:null};
}

function frame(ctx,b){
  const s=sessionAccess(ctx,b.sessionId);
  const session=view(s,ctx.now);
  if(s.state!=='OPEN')return {session,frame:null,result:null};
  if(s.last_frame_at!==null&&ctx.now-s.last_frame_at<MIN_FRAME_MS)fail(ctx,'STREAM_RATE_LIMIT','Preview frames are rate limited',429);
  if(sql(ctx,"UPDATE stream_sessions SET last_frame_at=?,frame_seq=frame_seq+1 WHERE id=? AND state='OPEN' AND frame_seq=?")
    .run(ctx.now,s.id,s.frame_seq).changes!==1)fail(ctx,'STREAM_CONFLICT','Preview frame sequence changed');
  const outcome=play(s);
  const png=renderFrame({scenario:s.scenario,seed:DEFAULT_SEED,elapsed:s.move_started_at===null?null:ctx.now-s.move_started_at,outcome,
    sessionId:s.id,remainingRatio:(s.expires_at-ctx.now)/limits.durationMs});
  return {session,frame:{mimeType:'image/png',encoding:'base64',data:png.toString('base64'),width:WIDTH,height:HEIGHT,
    sha256:createHash('sha256').update(png).digest('hex'),at:ctx.now,sequence:s.frame_seq+1},result:result(session,outcome)};
}

/** Dispatch inside the control plane's synchronous write transaction. Frame responses are ephemeral. */
export function handle(ctx,action,b={}){
  if(!ctx.actor||!id(ctx.actor.tenantId)||!id(ctx.actor.userId)||!Number.isSafeInteger(ctx.now)||ctx.now<0||ctx.now>MAX_CLOCK)
    fail(ctx,'FORBIDDEN','Authenticated tenant identity and server time are required',403);
  if(!b||typeof b!=='object'||Array.isArray(b))fail(ctx,'BAD_INPUT','Expected a preview request object',422);
  switch(action){
    case 'stream.open':return open(ctx,b);
    case 'stream.input':return input(ctx,b);
    case 'stream.frame':return frame(ctx,b);
    case 'stream.status':{
      const s=sessionAccess(ctx,b.sessionId),session=view(s,ctx.now);
      return {session,result:session.phase==='RESULT'?result(session,play(s)):null};
    }
    case 'stream.close':{
      const s=closeSession(ctx,sessionAccess(ctx,b.sessionId),'CLOSED');
      return {session:view(s,ctx.now),result:null};
    }
    default:fail(ctx,'NOT_FOUND','Unknown preview action',404);
  }
}
