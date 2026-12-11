import {createHash,randomBytes,randomUUID} from 'node:crypto';

const id=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/u.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/u.test(v);
const expiry=(now,v,max)=>Number.isSafeInteger(v)&&v>now&&v-now<=max;
const day=86_400_000, lifetime=30*day, candidateLifetime=15*60_000, defaultInvite=24, maxInvite=168;
const ordinaryRoles=['operator','reviewer','worker','buyer','auditor'];
const title=v=>typeof v==='string'&&v===v.trim()&&/^[- .·\p{L}\p{N}]{1,64}$/u.test(v)&&/[\p{L}\p{N}]/u.test(v);
const authorizationValue=/^Bearer (gft_[a-zA-Z0-9_-]{43})$/u;
const codePattern=/^gf[ir]_[a-zA-Z0-9_-]{43}$/u;
const secret=prefix=>prefix+randomBytes(32).toString('base64url');
const object=x=>x&&typeof x==='object'&&!Array.isArray(x)&&[Object.prototype,null].includes(Object.getPrototypeOf(x));
const exact=(v,required,optional=[])=>object(v)&&required.every(k=>Object.hasOwn(v,k))&&
  Object.keys(v).every(k=>required.includes(k)||optional.includes(k));
const when=now=>Number.isSafeInteger(now)&&now>0;

export const enabled=config=>config?.enabled===true;
// Malformed/revoked dynamic credentials must never fall back to static bearer auth.
export const isManagedAuthorization=header=>typeof header==='string'&&/^Bearer gft_/u.test(header);
export function install(db){
  db.exec(`
  CREATE TABLE IF NOT EXISTS gf_tenant_workspaces(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gf_tenant_certificate_use(
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL REFERENCES gf_tenant_workspaces(id), subject TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('WORKSPACE','OWNER_RECOVERY')), used_at INTEGER NOT NULL, token_sha TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gf_tenant_members(
    tenant TEXT NOT NULL REFERENCES gf_tenant_workspaces(id), user_id TEXT NOT NULL, role TEXT NOT NULL
      CHECK(role IN ('owner','operator','reviewer','worker','buyer','auditor')),
    state TEXT NOT NULL CHECK(state IN ('ACTIVE','REMOVED')), revision INTEGER NOT NULL CHECK(revision>=1),
    epoch INTEGER NOT NULL CHECK(epoch>=1), joined_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(tenant,user_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gf_tenant_invites(
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL REFERENCES gf_tenant_workspaces(id), target TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('owner','operator','reviewer','worker','buyer','auditor')),
    issuer TEXT NOT NULL, code_sha TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, expires INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('PENDING','EXPIRED','CANCELLED','USED')), closed_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS gf_tenant_live_invite ON gf_tenant_invites(tenant,target) WHERE state='PENDING';
  CREATE TABLE IF NOT EXISTS gf_tenant_access(
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL, user_id TEXT NOT NULL, epoch INTEGER NOT NULL,
    token_sha TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('ACTIVE','PENDING','REVOKED')),
    parent TEXT REFERENCES gf_tenant_access(id), created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER,
    FOREIGN KEY(tenant,user_id) REFERENCES gf_tenant_members(tenant,user_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS gf_tenant_primary_access ON gf_tenant_access(tenant,user_id) WHERE state='ACTIVE';
  CREATE UNIQUE INDEX IF NOT EXISTS gf_tenant_pending_access ON gf_tenant_access(tenant,user_id) WHERE state='PENDING';
  CREATE TABLE IF NOT EXISTS gf_tenant_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL REFERENCES gf_tenant_workspaces(id),
    actor TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS gf_tenant_events_immutable_update BEFORE UPDATE ON gf_tenant_events
    BEGIN SELECT RAISE(ABORT,'tenant journal is append only'); END;
  CREATE TRIGGER IF NOT EXISTS gf_tenant_events_immutable_delete BEFORE DELETE ON gf_tenant_events
    BEGIN SELECT RAISE(ABORT,'tenant journal is append only'); END;
  CREATE TRIGGER IF NOT EXISTS gf_tenant_used_cert_immutable_update BEFORE UPDATE ON gf_tenant_certificate_use
    BEGIN SELECT RAISE(ABORT,'operator certificate has been used'); END;
  CREATE TRIGGER IF NOT EXISTS gf_tenant_used_cert_immutable_delete BEFORE DELETE ON gf_tenant_certificate_use
    BEGIN SELECT RAISE(ABORT,'operator certificate has been used'); END;
  `);
}
const workspace=(db,tenant)=>db.prepare('SELECT * FROM gf_tenant_workspaces WHERE id=?').get(tenant);
const member=(db,tenant,user)=>db.prepare('SELECT * FROM gf_tenant_members WHERE tenant=? AND user_id=?').get(tenant,user);
const access=(db,tenant,user,credentialId)=>db.prepare('SELECT * FROM gf_tenant_access WHERE tenant=? AND user_id=? AND id=?').get(tenant,user,credentialId);
const display=row=>({userId:row.user_id,role:row.role,state:row.state,revision:row.revision,joinedAt:row.joined_at});
const tenantView=row=>({tenantId:row.id,name:row.name,createdAt:row.created});
const actorView=row=>({tenantId:row.tenant,userId:row.user_id,role:row.role});
const inviteView=(row,now)=>({id:row.id,userId:row.target,role:row.role,state:row.state==='PENDING'&&row.expires<=now?'EXPIRED':row.state,
  createdAt:row.created,expiresAt:row.expires});
const emit=(db,t,actor,kind,target,now)=>db.prepare('INSERT INTO gf_tenant_events(tenant,actor,kind,target,at) VALUES(?,?,?,?,?)')
  .run(t,actor,kind,target,now);
const accessRevoke=(db,a,now)=>db.prepare("UPDATE gf_tenant_access SET state='REVOKED',revoked=? WHERE id=? AND state <> 'REVOKED'").run(now,a);

export function isActiveRecipient(db,{tenantId,userId}={}){
  return id(tenantId)&&id(userId)&&member(db,tenantId,userId)?.state==='ACTIVE';
}
export function isManagedTenant(db,idValue){return id(idValue)&&!!workspace(db,idValue);}

/** Resolve fresh effective role and membership on every authenticated request. */
export function authenticate(db,header,now,config){
  const token=typeof header==='string'?authorizationValue.exec(header)?.[1]:null;
  if(!enabled(config)||!token||!when(now))return null;
  const found=db.prepare(`SELECT a.id AS credentialId,a.expires AS expiresAt,a.state AS credentialState,m.*
    FROM gf_tenant_access a JOIN gf_tenant_members m ON a.tenant=m.tenant AND a.user_id=m.user_id AND a.epoch=m.epoch
    WHERE a.token_sha=? AND a.expires>? AND a.state IN ('ACTIVE','PENDING') AND m.state='ACTIVE'`).get(sha(token),now);
  return found?{...actorView(found),managedTenant:true,credentialId:found.credentialId,rotationPending:found.credentialState==='PENDING'}:null;
}

function issueAccess(db,m,now,parent=null){
  const token=secret('gft_'),credentialId=randomUUID(),expiresAt=now+(parent?candidateLifetime:lifetime);
  db.prepare('INSERT INTO gf_tenant_access VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(credentialId,m.tenant,m.user_id,m.epoch,sha(token),
    parent?'PENDING':'ACTIVE',parent,now,expiresAt);
  return {token,expiresAt,credentialId,...(parent?{rotationPending:true}:{})};
}
function newMember(db,tenant,user,role,now){
  return db.prepare("INSERT INTO gf_tenant_members VALUES(?,?,?,'ACTIVE',1,1,?,?) RETURNING *").get(tenant,user,role,now,now);
}
/** Internal auth boundary: resolves live managed membership and its revocation epoch. */
export function getActiveMembership(db,tenantId,userId){
  if(!id(tenantId)||!id(userId))return null;
  const m=member(db,tenantId,userId),t=workspace(db,tenantId);
  return m?.state==='ACTIVE'&&t?{actor:actorView(m),tenant:tenantView(t),memberEpoch:m.epoch}:null;
}
function verifyOperatorCode(config,digest,now){
  const workspaces=Array.isArray(config.workspaces)&&config.workspaces.length<=2000?config.workspaces:[];
  const recoveries=config.allowOwnerRecovery===true&&Array.isArray(config.recoveries)&&config.recoveries.length<=2000?config.recoveries:[];
  const found=[...workspaces.filter(x=>x?.codeSha256===digest).map(x=>({...x,kind:'WORKSPACE',ref:x.enrollmentId,userId:x.ownerUserId})),
    ...recoveries.filter(x=>x?.codeSha256===digest).map(x=>({...x,kind:'OWNER_RECOVERY',ref:x.recoveryId}))];
  if(found.length!==1)return null;
  const x=found[0];
  return x.approved===true&&id(x.ref)&&id(x.tenantId)&&id(x.userId)&&hex(x.codeSha256)&&
    expiry(now,x.validUntil,7*day)&&(x.validAfter===undefined||Number.isSafeInteger(x.validAfter)&&x.validAfter<=now&&x.validAfter<x.validUntil)&&
    (x.kind==='OWNER_RECOVERY'||title(x.workspaceName))?x:null;
}

/** Trusted wrapper only. Invitation consumption does not inherently issue a commercial credential. */
export function enrollMembership(ctx,b,{allowOwnerRecovery=true,acceptRole=()=>true}={}){
  const {db,now,tenants:config,fail}=ctx;
  if(!enabled(config))fail('TENANT_ENROLLMENT_DISABLED','受控开户尚未开放。',404);
  const deny=()=>fail('TENANT_INVITE_UNAVAILABLE','邀请无效、已使用、已过期或已撤销。',403);
  if(!when(now)||!exact(b,['inviteCode'])||typeof b.inviteCode!=='string'||!codePattern.test(b.inviteCode))return deny();
  const code=b.inviteCode, digest=sha(code);
  if(code.startsWith('gfr_')){
    const x=verifyOperatorCode(config,digest,now);
    if(!x||db.prepare('SELECT 1 FROM gf_tenant_certificate_use WHERE id=? OR token_sha=?').get(x.ref,digest))return deny();
    if(x.kind==='OWNER_RECOVERY'&&!allowOwnerRecovery)return deny();
    if(acceptRole('owner')!==true)return deny();
    let m;
    if(x.kind==='WORKSPACE'){
      if(workspace(db,x.tenantId)||typeof ctx.isReservedTenant!=='function'||ctx.isReservedTenant(x.tenantId)!==false)return deny();
      db.prepare('INSERT INTO gf_tenant_workspaces VALUES(?,?,?)').run(x.tenantId,x.workspaceName,now);
      m=newMember(db,x.tenantId,x.userId,'owner',now);
    }else{
      m=member(db,x.tenantId,x.userId);
      if(m?.state!=='ACTIVE'||m.role!=='owner')return deny();
      db.prepare("UPDATE gf_tenant_access SET state='REVOKED',revoked=? WHERE tenant=? AND user_id=? AND state<>'REVOKED'").run(now,m.tenant,m.user_id);
      m=db.prepare('UPDATE gf_tenant_members SET epoch=epoch+1,revision=revision+1,updated_at=? WHERE tenant=? AND user_id=? RETURNING *').get(now,m.tenant,m.user_id);
    }
    db.prepare('INSERT INTO gf_tenant_certificate_use VALUES(?,?,?,?,?,?)').run(x.ref,x.tenantId,x.userId,x.kind,now,digest);
    emit(db,x.tenantId,'operator-approved',x.kind==='WORKSPACE'?'WORKSPACE_OPENED':'OWNER_ACCESS_RECOVERED',x.userId,now);
    return getActiveMembership(db,m.tenant,m.user_id);
  }
  if(!code.startsWith('gfi_'))return deny();
  const invitation=db.prepare("SELECT * FROM gf_tenant_invites WHERE code_sha=? AND state='PENDING' AND expires>?").get(digest,now);
  if(!invitation||invitation.role==='owner'&&config.allowOwnerDelegation!==true||member(db,invitation.tenant,invitation.target)||
     acceptRole(invitation.role)!==true)return deny();
  if(db.prepare('SELECT count(*) AS n FROM gf_tenant_members WHERE tenant=?').get(invitation.tenant).n>=200)return deny();
  const issuer=member(db,invitation.tenant,invitation.issuer);
  if(issuer?.state!=='ACTIVE'||issuer.role!=='owner')return deny();
  if(db.prepare("UPDATE gf_tenant_invites SET state='USED',closed_at=? WHERE id=? AND state='PENDING' AND expires>?").run(now,invitation.id,now).changes!==1)return deny();
  const m=newMember(db,invitation.tenant,invitation.target,invitation.role,now);
  emit(db,invitation.tenant,invitation.target,'INVITE_ACCEPTED',invitation.id,now);
  return getActiveMembership(db,m.tenant,m.user_id);
}

/** Existing commercial HTTP enrollment alone issues a commercial credential. */
export function enroll(ctx,b){
  const {actor,tenant}=enrollMembership(ctx,b);
  const credential=issueAccess(ctx.db,member(ctx.db,actor.tenantId,actor.userId),ctx.now);
  return {actor,tenant,credential};
}

function current(ctx,action){
  const {actor,db,fail,now}=ctx;
  if(!enabled(ctx.tenants))fail('TENANT_MANAGEMENT_DISABLED','租户开户和成员管理未开放。',404);
  if(!when(now)||actor?.managedTenant!==true||![actor.tenantId,actor.userId,actor.credentialId].every(id))
    fail('TENANT_MANAGED_REQUIRED','仅可管理已通过受控方式开户的工作室。',403);
  const m=member(db,actor.tenantId,actor.userId),a=access(db,actor.tenantId,actor.userId,actor.credentialId);
  if(m?.state!=='ACTIVE'||!a||a.epoch!==m.epoch||a.expires<=now||
      !(a.state==='ACTIVE'&&action!=='tenants.confirm_access'||a.state==='PENDING'&&action==='tenants.confirm_access'))
    fail('TENANT_ACCESS_UNAVAILABLE','工作室访问令牌已撤销、已过期或未完成轮换。',403);
  return {m,a,t:m.tenant,u:m.user_id};
}
export function handle(ctx,action,b={}){
  const {db,fail,now}=ctx,{m,a,t,u}=current(ctx,action);
  const needOwner=()=>{if(m.role!=='owner')fail('TENANT_OWNER_REQUIRED','只有当前工作室负责人可管理成员和邀请。',403);};
  const bad=()=>fail('BAD_INPUT','请核对成员、邀请与修订号输入。',422);
  if(action==='tenants.me'){
    if(!exact(b,[]))bad();
    return {tenant:tenantView(workspace(db,t)),actor:actorView(m),member:display(m),credentialExpiresAt:a.expires,
      canDelegateOwner:m.role==='owner'&&ctx.tenants.allowOwnerDelegation===true};
  }
  if(action==='tenants.list'){
    needOwner();if(!exact(b,[]))bad();
    return {members:db.prepare('SELECT * FROM gf_tenant_members WHERE tenant=? ORDER BY joined_at,user_id LIMIT 200').all(t).map(display),
      invitations:db.prepare('SELECT * FROM gf_tenant_invites WHERE tenant=? ORDER BY created DESC,id LIMIT 100').all(t).map(x=>inviteView(x,now))};
  }
  if(action==='tenants.audit'){
    if(!['owner','auditor'].includes(m.role))fail('TENANT_OWNER_REQUIRED','只有本工作室的负责人或审计员可见。',403);
    if(!exact(b,[]))bad();
    return {events:db.prepare('SELECT seq,actor,kind,target,at FROM gf_tenant_events WHERE tenant=? ORDER BY seq DESC LIMIT 100').all(t)};
  }
  if(action==='tenants.invite'){
    needOwner();
    if(!exact(b,['userId','role'],['expiresInHours'])||!id(b.userId)||
        !(ordinaryRoles.includes(b.role)||b.role==='owner'&&ctx.tenants.allowOwnerDelegation===true))bad();
    const hours=b.expiresInHours??defaultInvite;
    if(!Number.isSafeInteger(hours)||hours<1||hours>maxInvite)bad();
    if(member(db,t,b.userId))fail('TENANT_MEMBER_EXISTS','该标识已经使用；停用后不得复用旧成员标识。',409);
    db.prepare("UPDATE gf_tenant_invites SET state='EXPIRED',closed_at=? WHERE tenant=? AND target=? AND state='PENDING' AND expires<=?").run(now,t,b.userId,now);
    if(db.prepare("SELECT 1 FROM gf_tenant_invites WHERE tenant=? AND target=? AND state='PENDING'").get(t,b.userId))
      fail('TENANT_INVITE_EXISTS','该成员已有未关闭的邀请。不会重新显示旧邀请码。',409);
    if(db.prepare("SELECT count(*) AS n FROM gf_tenant_members WHERE tenant=?").get(t).n>=200||
        db.prepare("SELECT count(*) AS n FROM gf_tenant_invites WHERE tenant=? AND state='PENDING' AND expires>?").get(t,now).n>=30)
      fail('TENANT_MEMBER_LIMIT','达到工作室成员或待处理邀请上限。',409);
    const code=secret('gfi_'),invitationId=randomUUID(),expiresAt=now+hours*3_600_000;
    const invitation=db.prepare("INSERT INTO gf_tenant_invites VALUES(?,?,?,?,?,?,?,?,'PENDING',NULL) RETURNING *")
      .get(invitationId,t,b.userId,b.role,u,sha(code),now,expiresAt);
    emit(db,t,u,'INVITE_CREATED',invitationId,now);
    return {invitation:inviteView(invitation,now),inviteCode:code};
  }
  if(action==='tenants.cancel_invite'){
    needOwner();if(!exact(b,['inviteId'])||!id(b.inviteId))bad();
    const invitation=db.prepare("UPDATE gf_tenant_invites SET state='CANCELLED',closed_at=? WHERE id=? AND tenant=? AND state='PENDING' AND expires>? RETURNING *").get(now,b.inviteId,t,now);
    if(!invitation)fail('TENANT_INVITE_UNAVAILABLE','没有可撤销的同工作室邀请。',404);
    emit(db,t,u,'INVITE_CANCELLED',b.inviteId,now);return {invitation:inviteView(invitation,now)};
  }
  if(action==='tenants.update_member'){
    needOwner();
    if(!exact(b,['userId','revision','operation'],['role'])||!id(b.userId)||!Number.isSafeInteger(b.revision)||b.revision<1||
      !(b.operation==='REMOVE'&&b.role===undefined||b.operation==='SET_ROLE'&&ordinaryRoles.includes(b.role)))bad();
    const target=member(db,t,b.userId);
    if(target?.state!=='ACTIVE')fail('TENANT_MEMBER_UNAVAILABLE','没有可管理的同工作室成员。',404);
    if(target.revision!==b.revision)fail('TENANT_REVISION_CONFLICT','成员状态已变化，请刷新并重新确认。',409);
    if(target.role==='owner'&&!db.prepare(`SELECT 1 FROM gf_tenant_members m JOIN gf_tenant_access a ON
      a.tenant=m.tenant AND a.user_id=m.user_id AND a.epoch=m.epoch WHERE m.tenant=? AND m.user_id<>? AND
      m.role='owner' AND m.state='ACTIVE' AND a.state='ACTIVE' AND a.expires>? LIMIT 1`).get(t,b.userId,now)){
      fail('TENANT_LAST_OWNER','必须保留至少一位持有有效访问凭据的负责人。',409);
    }
    const removing=b.operation==='REMOVE';
    const effective=db.prepare(`UPDATE gf_tenant_members SET role=?,state=?,revision=revision+1,epoch=epoch+?,updated_at=?
      WHERE tenant=? AND user_id=? AND revision=? RETURNING *`).get(removing?target.role:b.role,removing?'REMOVED':'ACTIVE',
      removing?1:0,now,t,b.userId,b.revision);
    if(removing)db.prepare("UPDATE gf_tenant_access SET state='REVOKED',revoked=? WHERE tenant=? AND user_id=? AND state<>'REVOKED'").run(now,t,b.userId);
    if(removing||target.role==='owner')db.prepare("UPDATE gf_tenant_invites SET state='CANCELLED',closed_at=? WHERE tenant=? AND issuer=? AND state='PENDING'").run(now,t,b.userId);
    emit(db,t,u,removing?'MEMBER_REMOVED':'MEMBER_ROLE_UPDATED',b.userId,now);
    return {member:display(effective)};
  }
  if(action==='tenants.rotate_access'){
    if(!exact(b,[]))bad();
    db.prepare("UPDATE gf_tenant_access SET state='REVOKED',revoked=? WHERE tenant=? AND user_id=? AND state='PENDING' AND expires<=?").run(now,t,u,now);
    if(db.prepare("SELECT 1 FROM gf_tenant_access WHERE tenant=? AND user_id=? AND state='PENDING'").get(t,u))
      fail('TENANT_ROTATION_PENDING','已有一份未到期的新凭据；它只显示一次，未确认则旧凭据不变。',409);
    const credential=issueAccess(db,m,now,a.id);
    emit(db,t,u,'ACCESS_ROTATION_STARTED',credential.credentialId,now);
    return {credential};
  }
  if(action==='tenants.confirm_access'){
    if(!exact(b,[]))bad();
    const parent=access(db,t,u,a.parent);
    if(!parent||parent.state!=='ACTIVE'||parent.epoch!==a.epoch)
      fail('TENANT_ACCESS_UNAVAILABLE','原凭据已失效；无法确认此轮换。',403);
    accessRevoke(db,parent.id,now);
    const expiresAt=now+lifetime;
    if(db.prepare("UPDATE gf_tenant_access SET state='ACTIVE',expires=? WHERE id=? AND state='PENDING' AND expires>?").run(expiresAt,a.id,now).changes!==1)
      fail('TENANT_ACCESS_UNAVAILABLE','轮换凭据已过期。',403);
    emit(db,t,u,'ACCESS_ROTATION_CONFIRMED',a.id,now);
    return {rotated:true,expiresAt,actor:actorView(m)};
  }
  fail('NOT_FOUND','未知工作室管理动作。',404);
}
