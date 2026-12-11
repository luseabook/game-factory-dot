import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {enrollMembership,getActiveMembership} from '../commercial-tenants/index.mjs';
import {listTemplates,createTemplateDraft,renderDraftFrame} from '../studio-templates/index.mjs';

const safeId=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/u.test(x);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(x);
const sha=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const doc=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&[null,Object.prototype].includes(Object.getPrototypeOf(x));
const exact=(x,required,optional=[])=>doc(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const canon=x=>Array.isArray(x)?x.map(canon):doc(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canon(x[k])])):x;
const fingerprint=(...x)=>sha(JSON.stringify(canon(x)));
const roles=new Set(['owner','operator','reviewer','worker','auditor']);
const writers=new Set(['owner','operator']);
const feedbackWriters=new Set(['owner','operator','reviewer']);
const maxDrafts=100,maxFeedback=100,maxFrame=1024*1024;
const day=86400000,lifetime=14*day;
export const COOKIE_NAME='gf_studio_session';
const secretRE=/^[A-Za-z0-9_-]{43}$/u;
const inviteRE=/^(?:gfr_|gfi_|gfsr_)[A-Za-z0-9_-]{43}$/u;
function clock(x){return Number.isSafeInteger(x)&&x>0;}

export const enabled=(studio,tenants)=>studio?.enabled===true&&tenants?.enabled===true;
export function install(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS gf_studio_sessions(
      session_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, member_epoch INTEGER NOT NULL CHECK(member_epoch>0),
      issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
      FOREIGN KEY(tenant_id,user_id) REFERENCES gf_tenant_members(tenant,user_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gf_studio_sessions_expire ON gf_studio_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS gf_studio_reentry_used(
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
      member_epoch INTEGER NOT NULL CHECK(member_epoch>0), consumed_at INTEGER NOT NULL,
      FOREIGN KEY(tenant_id,user_id) REFERENCES gf_tenant_members(tenant,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_studio_drafts(
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(tenant_id,id),
      FOREIGN KEY(tenant_id,created_by) REFERENCES gf_tenant_members(tenant,user_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gf_studio_drafts_by_tenant ON gf_studio_drafts(tenant_id,created_at DESC,id);
    CREATE TABLE IF NOT EXISTS gf_studio_versions(
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, draft_id TEXT NOT NULL, version_number INTEGER NOT NULL CHECK(version_number>0),
      title TEXT NOT NULL, template_id TEXT NOT NULL, difficulty TEXT NOT NULL, theme TEXT NOT NULL,
      archive_sha TEXT NOT NULL, frame BLOB NOT NULL, frame_csp TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(tenant_id,draft_id,version_number), UNIQUE(tenant_id,draft_id,id),
      FOREIGN KEY(tenant_id,draft_id) REFERENCES gf_studio_drafts(tenant_id,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gf_studio_feedback(
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, draft_id TEXT NOT NULL, version_id TEXT NOT NULL, user_id TEXT NOT NULL,
      rating INTEGER CHECK(rating IS NULL OR rating BETWEEN 1 AND 5), comment TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(tenant_id,draft_id,version_id) REFERENCES gf_studio_versions(tenant_id,draft_id,id),
      FOREIGN KEY(tenant_id,user_id) REFERENCES gf_tenant_members(tenant,user_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gf_studio_feedback_version ON gf_studio_feedback(tenant_id,draft_id,version_id,created_at,id);
    CREATE TABLE IF NOT EXISTS gf_studio_writes(
      tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, op_key TEXT NOT NULL, request_sha TEXT NOT NULL, resource_id TEXT NOT NULL,
      PRIMARY KEY(tenant_id,user_id,op_key), FOREIGN KEY(tenant_id,user_id) REFERENCES gf_tenant_members(tenant,user_id)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS gf_studio_reentry_immutable_update BEFORE UPDATE ON gf_studio_reentry_used BEGIN SELECT RAISE(ABORT,'Studio access use is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_studio_reentry_immutable_delete BEFORE DELETE ON gf_studio_reentry_used BEGIN SELECT RAISE(ABORT,'Studio access use is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_studio_versions_immutable_update BEFORE UPDATE ON gf_studio_versions BEGIN SELECT RAISE(ABORT,'Studio version is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_studio_versions_immutable_delete BEFORE DELETE ON gf_studio_versions BEGIN SELECT RAISE(ABORT,'Studio version is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_studio_feedback_immutable_update BEFORE UPDATE ON gf_studio_feedback BEGIN SELECT RAISE(ABORT,'Studio feedback is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS gf_studio_feedback_immutable_delete BEFORE DELETE ON gf_studio_feedback BEGIN SELECT RAISE(ABORT,'Studio feedback is immutable'); END;
  `);
}

export function readCookie(header){
  if(typeof header!=='string'||header.length>8192)return null;
  let value=null;
  for(const entry of header.split(';')){
    const [key,...other]=entry.trim().split('=');
    if(key!==COOKIE_NAME)continue;
    if(value!==null||other.length!==1||!secretRE.test(other[0]))return null;
    value=other[0];
  }
  return value;
}
export function cookie(value=null){
  if(value!==null&&!secretRE.test(value))throw Error('Invalid Studio cookie');
  return `${COOKIE_NAME}=${value??''}; Path=/studio/; Max-Age=${value===null?0:lifetime/1000}; HttpOnly; Secure; SameSite=Strict`;
}
function needFeature(ctx){if(!enabled(ctx.studio,ctx.tenants))ctx.fail('NOT_FOUND','此环境尚未开放入门工作室。',404);}
const unavailable=ctx=>ctx.fail('STUDIO_SESSION_REQUIRED','需要有效的工作室会话。请用经核验的邀请或重入码进入。',401);
const inviteUnavailable=ctx=>ctx.fail('STUDIO_INVITE_UNAVAILABLE','邀请或重入码无效、已使用或已过期。',403);
const forbidden=ctx=>ctx.fail('STUDIO_ROLE_REQUIRED','当前工作室身份不能创建试玩草稿。',403);
const missing=ctx=>ctx.fail('STUDIO_DRAFT_NOT_FOUND','没有找到当前工作室可查看的草稿。',404);
const boundedKey=x=>typeof x==='string'&&x.length>=8&&safeId(x);
function actorView(m,expiresAt){return {actor:m.actor,tenant:m.tenant,expiresAt,
  capabilities:{createDraft:writers.has(m.actor.role),leaveFeedback:feedbackWriters.has(m.actor.role)}};}
function activeAllowed(ctx,m){return m&&roles.has(m.actor.role)&&typeof ctx.isLegacyTenant==='function'&&ctx.isLegacyTenant(m.actor.tenantId)===false;}
function reentry(ctx,code){
  const {db,studio,now}=ctx, d=sha(code);
  const records=Array.isArray(studio.accessLinks)&&studio.accessLinks.length<=2000?studio.accessLinks:[];
  const possible=records.filter(r=>r?.codeSha256===d);
  if(possible.length!==1)return inviteUnavailable(ctx);
  const x=possible[0];
  if(x.approved!==true||!safeId(x.id)||!safeId(x.tenantId)||!safeId(x.userId)||!Number.isSafeInteger(x.memberEpoch)||x.memberEpoch<1||
    !digest(x.codeSha256)||!clock(x.validUntil)||x.validUntil<=now||x.validUntil-now>7*day||
    x.validAfter!==undefined&&(!clock(x.validAfter)||x.validAfter>now||x.validAfter>=x.validUntil))return inviteUnavailable(ctx);
  const m=getActiveMembership(db,x.tenantId,x.userId);
  if(!activeAllowed(ctx,m)||m.memberEpoch!==x.memberEpoch||
    db.prepare('SELECT 1 FROM gf_studio_reentry_used WHERE id=? OR code_hash=?').get(x.id,d))return inviteUnavailable(ctx);
  db.prepare('INSERT INTO gf_studio_reentry_used VALUES(?,?,?,?,?,?)').run(x.id,d,x.tenantId,x.userId,m.memberEpoch,now);
  return m;
}

/** Onboarding/re-entry and hash-only session creation must share the same immediate transaction. */
export function createSession(ctx,input,currentValue=null){
  needFeature(ctx);
  const {db,now}=ctx;
  if(!clock(now)||!exact(input,['inviteCode'])||typeof input.inviteCode!=='string'||!inviteRE.test(input.inviteCode))return inviteUnavailable(ctx);
  if(currentValue&&lookupSession(ctx,currentValue))ctx.fail('STUDIO_SIGN_OUT_REQUIRED','请先退出当前工作室，再使用另一份邀请。',409);
  const code=input.inviteCode;
  let m;
  if(code.startsWith('gfsr_'))m=reentry(ctx,code);
  else{
    try{m=enrollMembership(ctx,{inviteCode:code},{allowOwnerRecovery:false,acceptRole:role=>roles.has(role)});}
    catch(e){if(e?.code==='TENANT_INVITE_UNAVAILABLE')return inviteUnavailable(ctx);throw e;}
  }
  if(!activeAllowed(ctx,m))return inviteUnavailable(ctx);
  const {tenantId,userId}=m.actor;
  // Limit active browser seats even under operator-approved repeated access.
  db.prepare(`DELETE FROM gf_studio_sessions WHERE expires_at<=? OR (revoked_at IS NOT NULL AND revoked_at<=?)`).run(now,now-day);
  const recent=db.prepare(`SELECT session_hash FROM gf_studio_sessions WHERE tenant_id=? AND user_id=?
     AND member_epoch=? AND expires_at>? AND revoked_at IS NULL ORDER BY issued_at DESC,rowid DESC LIMIT -1 OFFSET 4`)
    .all(tenantId,userId,m.memberEpoch,now);
  for(const old of recent)db.prepare('UPDATE gf_studio_sessions SET revoked_at=? WHERE session_hash=?').run(now,old.session_hash);
  const value=randomBytes(32).toString('base64url'), expiresAt=now+lifetime;
  db.prepare('INSERT INTO gf_studio_sessions VALUES(?,?,?,?,?,?,NULL)').run(sha(value),tenantId,userId,m.memberEpoch,now,expiresAt);
  return {sessionValue:value,data:actorView(m,expiresAt)};
}
export function lookupSession(ctx,value){
  if(!enabled(ctx.studio,ctx.tenants)||typeof value!=='string'||!secretRE.test(value)||!clock(ctx.now))return null;
  const row=ctx.db.prepare('SELECT * FROM gf_studio_sessions WHERE session_hash=? AND expires_at>? AND revoked_at IS NULL').get(sha(value),ctx.now);
  if(!row)return null;
  const m=getActiveMembership(ctx.db,row.tenant_id,row.user_id);
  if(!activeAllowed(ctx,m)||m.memberEpoch!==row.member_epoch)return null;
  return actorView(m,row.expires_at);
}
export function getSession(ctx,value){needFeature(ctx);return lookupSession(ctx,value)??unavailable(ctx);}
export function signOut(ctx,value){
  needFeature(ctx);
  if(typeof value==='string'&&secretRE.test(value)){
    ctx.db.prepare('UPDATE gf_studio_sessions SET revoked_at=? WHERE session_hash=? AND revoked_at IS NULL').run(ctx.now,sha(value));
  }
  return {signedOut:true};
}

function currentDraft(db,tenant,id){
  return db.prepare(`SELECT v.id AS version_id,v.draft_id AS id,v.title,v.template_id,v.difficulty,v.theme,v.archive_sha,v.version_number,
    d.created_by,d.created_at,(SELECT count(*) FROM gf_studio_feedback f WHERE f.tenant_id=v.tenant_id AND f.draft_id=v.draft_id AND f.version_id=v.id) AS feedback_count
    FROM gf_studio_versions v JOIN gf_studio_drafts d ON v.tenant_id=d.tenant_id AND v.draft_id=d.id
    WHERE v.tenant_id=? AND v.draft_id=? ORDER BY v.version_number DESC LIMIT 1`).get(tenant,id);
}
function publicFeedback(row){return {id:row.id,draftId:row.draft_id,versionId:row.version_id,rating:row.rating,comment:row.comment,createdAt:row.created_at};}
const playPath=id=>'/studio/api/drafts/'+id+'/play';
function publicDraft(row){return {id:row.id,title:row.title,templateId:row.template_id,difficulty:row.difficulty,theme:row.theme,versionId:row.version_id,
  version:row.version_number,sha256:row.archive_sha,createdAt:row.created_at,feedbackCount:row.feedback_count,playPath:playPath(row.id)};}
function detail(ctx,row,actor){
  const data=publicDraft(row);
  const feedback=ctx.db.prepare('SELECT * FROM gf_studio_feedback WHERE tenant_id=? AND draft_id=? AND version_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100')
    .all(actor.tenantId,data.id,data.versionId).map(publicFeedback);
  return {draft:{...data,feedback}};
}
function lock(ctx,id,actor){if(!uuid(id))return missing(ctx);return currentDraft(ctx.db,actor.tenantId,id)??missing(ctx);}
function validArchive(frame,csp,hash){
  if(!Buffer.isBuffer(frame)||frame.length<1||frame.length>maxFrame||!digest(hash)||sha(frame)!==hash||
    typeof csp!=='string'||csp.length>1200||/[\r\n]/u.test(csp))return false;
  // Re-derive the only acceptable policy from the two exact archived inline assets.
  // Duplicate/alternate directives (including an earlier wider sandbox) cannot pass.
  const html=frame.toString('utf8'),scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)],
    styles=[...html.matchAll(/<style>([\s\S]*?)<\/style>/gu)];
  if(scripts.length!==1||styles.length!==1)return false;
  const source=text=>"'sha256-"+createHash('sha256').update(text,'utf8').digest('base64')+"'";
  return csp===["default-src 'none'",'script-src '+source(scripts[0][1]),'style-src '+source(styles[0][1]),"connect-src 'none'",
    "object-src 'none'","base-uri 'none'","form-action 'none'","frame-ancestors 'self'",'sandbox allow-scripts'].join('; ');
}
function generate(ctx,selection){
  const raw=renderDraftFrame(selection),csp=raw?.contentSecurityPolicy+'; sandbox allow-scripts';
  if(!validArchive(raw?.bytes,csp,raw?.sha256)||raw.mediaType!=='text/html; charset=utf-8')
    ctx.fail('STUDIO_TEMPLATE_UNAVAILABLE','当前模板没有通过试玩构建验证。',503);
  return {...raw,contentSecurityPolicy:csp};
}
const templatePath=id=>'/studio/api/templates/'+id+'/play';
function retry(ctx,key,actor,bodySha){
  if(key===undefined)return null;
  if(!boundedKey(key))ctx.fail('STUDIO_IDEMPOTENCY_INVALID','业务键格式不正确。',422);
  const prev=ctx.db.prepare('SELECT request_sha,resource_id FROM gf_studio_writes WHERE tenant_id=? AND user_id=? AND op_key=?').get(actor.tenantId,actor.userId,key);
  if(prev&&prev.request_sha!==bodySha)ctx.fail('STUDIO_IDEMPOTENCY_CONFLICT','这个业务键已记录了另一项操作。',409);
  return prev?.resource_id??null;
}
function saveWrite(ctx,key,actor,bodySha,id){
  if(key!==undefined)ctx.db.prepare('INSERT INTO gf_studio_writes VALUES(?,?,?,?,?)').run(actor.tenantId,actor.userId,key,bodySha,id);
}
const bad=ctx=>ctx.fail('STUDIO_BAD_INPUT','请核对草稿或反馈的字段。',422);
function titleSelection(ctx,input){
  if(!exact(input,['templateId'],['title','difficulty','theme']))return bad(ctx);
  try{return createTemplateDraft(input.templateId,{...Object.fromEntries(Object.entries(input).filter(([key])=>key!=='templateId'))});}
  catch{return bad(ctx);}
}
function buildDraft(ctx,actor,input,key){
  if(!writers.has(actor.role))return forbidden(ctx);
  const selected=titleSelection(ctx,input), bodySha=fingerprint('draft',selected);
  const prev=retry(ctx,key,actor,bodySha);
  if(prev)return detail(ctx,lock(ctx,prev,actor),actor);
  if(ctx.db.prepare('SELECT count(*) AS n FROM gf_studio_drafts WHERE tenant_id=?').get(actor.tenantId).n>=maxDrafts)
    ctx.fail('STUDIO_DRAFT_LIMIT','这个工作室的草稿已达到上限。',409);
  const frame=generate(ctx,selected);
  const draftId=randomUUID(),versionId=randomUUID();
  ctx.db.prepare('INSERT INTO gf_studio_drafts VALUES(?,?,?,?)').run(draftId,actor.tenantId,actor.userId,ctx.now);
  ctx.db.prepare('INSERT INTO gf_studio_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(versionId,actor.tenantId,draftId,1,
    selected.title,selected.templateId,selected.difficulty,selected.theme,frame.sha256,frame.bytes,frame.contentSecurityPolicy,ctx.now);
  saveWrite(ctx,key,actor,bodySha,draftId);
  return detail(ctx,lock(ctx,draftId,actor),actor);
}
function recordFeedback(ctx,actor,id,input,key){
  const current=lock(ctx,id,actor);
  if(!feedbackWriters.has(actor.role))ctx.fail('STUDIO_ROLE_REQUIRED','当前工作室身份只能读取反馈。',403);
  if(!exact(input,['versionId','comment'],['rating'])||!uuid(input.versionId)||
      input.rating!=null&&(!Number.isInteger(input.rating)||input.rating<1||input.rating>5)||
      typeof input.comment!=='string'||input.comment.length>1000||/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u.test(input.comment)||!input.comment.trim())return bad(ctx);
  if(input.versionId!==current.version_id)ctx.fail('STUDIO_VERSION_MISMATCH','反馈必须对应当前实际试玩的版本。',409);
  const comment=input.comment.trim(),rating=input.rating??null,bodySha=fingerprint('feedback',id,input.versionId,rating,comment);
  const prev=retry(ctx,key,actor,bodySha);
  if(prev){
    const row=ctx.db.prepare('SELECT * FROM gf_studio_feedback WHERE tenant_id=? AND draft_id=? AND version_id=? AND id=?')
      .get(actor.tenantId,id,current.version_id,prev);
    return row?{feedback:publicFeedback(row)}:missing(ctx);
  }
  if(current.feedback_count>=maxFeedback)ctx.fail('STUDIO_FEEDBACK_LIMIT','此草稿已达到反馈上限。',409);
  const row=ctx.db.prepare('INSERT INTO gf_studio_feedback VALUES(?,?,?,?,?,?,?,?) RETURNING *').get(randomUUID(),actor.tenantId,id,input.versionId,
    actor.userId,rating,comment,ctx.now);
  saveWrite(ctx,key,actor,bodySha,row.id);
  return {feedback:publicFeedback(row)};
}

/** Access is re-resolved even for the immutable frame and for idempotent rewrites. */
export function handle(ctx,value,action,{id,body,key}={}){
  const {actor}=getSession(ctx,value);
  if(action==='templates')return {templates:listTemplates().map(t=>({...t,previewPath:templatePath(t.id)}))};
  if(action==='templatePlay'){
    if(!listTemplates().some(t=>t.id===id))ctx.fail('STUDIO_TEMPLATE_NOT_FOUND','没有找到该试玩模板。',404);
    return generate(ctx,createTemplateDraft(id));
  }
  if(action==='list'){
    const rows=ctx.db.prepare('SELECT id FROM gf_studio_drafts WHERE tenant_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100').all(actor.tenantId);
    return {drafts:rows.flatMap(({id:projectId})=>{const row=currentDraft(ctx.db,actor.tenantId,projectId);return row?[publicDraft(row)]:[];})};
  }
  if(action==='create')return buildDraft(ctx,actor,body,key);
  if(action==='detail')return detail(ctx,lock(ctx,id,actor),actor);
  if(action==='feedback')return recordFeedback(ctx,actor,id,body,key);
  if(action==='play'){
    const current=lock(ctx,id,actor);
    const row=ctx.db.prepare('SELECT archive_sha,frame,frame_csp FROM gf_studio_versions WHERE tenant_id=? AND draft_id=? AND id=?')
      .get(actor.tenantId,id,current.version_id);
    const bytes=row?.frame&&Buffer.from(row.frame);
    if(!validArchive(bytes,row?.frame_csp,row?.archive_sha))ctx.fail('STUDIO_ARCHIVE_UNAVAILABLE','该试玩版本的归档无法核验。',503);
    return {bytes,sha256:row.archive_sha,contentSecurityPolicy:row.frame_csp};
  }
  missing(ctx);
}
