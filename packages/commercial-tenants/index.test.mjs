import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {install,authenticate,handle,enroll,enrollMembership,getActiveMembership,isManagedTenant,isManagedAuthorization,isActiveRecipient} from './index.mjs';

const day=86_400_000, now=1_800_000_000_000;
const newCode=()=>`gfr_${randomBytes(32).toString('base64url')}`;
const sha=v=>createHash('sha256').update(v).digest('hex');
const fails=code=>err=>err.code===code;
const token=x=>x.credential.token;

function harness(t,settings={}){
  const db=new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON');install(db);t.after(()=>db.close());
  const code=newCode(),otherCode=newCode(),collisionCode=newCode(),config={enabled:true,workspaces:[
    {enrollmentId:'foundation-one',tenantId:'studio-one',ownerUserId:'founder-one',workspaceName:'独立工作室 一号',codeSha256:sha(code),validUntil:now+day,approved:true},
    {enrollmentId:'foundation-two',tenantId:'studio-two',ownerUserId:'founder-two',workspaceName:'独立工作室 二号',codeSha256:sha(otherCode),validUntil:now+day,approved:true},
    {enrollmentId:'collision',tenantId:'legacy-studio',ownerUserId:'not-legacy',workspaceName:'现存租户',codeSha256:sha(collisionCode),validUntil:now+day,approved:true},
  ],...settings};
  const reserved=new Set(['legacy-studio']);
  const fail=(code,message,status)=>{throw Object.assign(Error(message),{code,status});};
  const base=at=>({db,now:at,fail,tenants:config,isReservedTenant:id=>reserved.has(id)});
  function tx(fn){db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}
  const auth=(credential,at=now)=>authenticate(db,'Bearer '+credential,at,config);
  return {db,code,otherCode,collisionCode,config,auth,reserved,tx,
    open:(supplied=code,at=now,extra={})=>tx(()=>enroll(base(at),{inviteCode:supplied,...extra})),
    openMembership:(supplied=code,options,at=now)=>tx(()=>enrollMembership(base(at),{inviteCode:supplied},options)),
    run:(credential,action,body={},at=now)=>tx(()=>handle({...base(at),actor:auth(credential,at)},'tenants.'+action,body))};
}

test('default closed, exact operator-approved founder only, no replays or legacy tenant takeover',t=>{
  const f=harness(t,{enabled:false});
  assert.throws(()=>f.open(),fails('TENANT_ENROLLMENT_DISABLED'));
  f.config.enabled=true;
  assert.throws(()=>f.open(f.collisionCode),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.throws(()=>f.open(f.code,now,{tenantId:'studio-two'}),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.throws(()=>f.open(f.code,now+day),fails('TENANT_INVITE_UNAVAILABLE'));
  f.config.workspaces[0].approved=false;
  assert.throws(()=>f.open(),fails('TENANT_INVITE_UNAVAILABLE'));
  f.config.workspaces[0].approved=true;
  const a=f.open();
  assert.deepEqual(a.actor,{tenantId:'studio-one',userId:'founder-one',role:'owner'});
  assert.equal(isManagedTenant(f.db,'studio-one'),true);assert.equal(isManagedTenant(f.db,'legacy-studio'),false);
  assert.equal(isManagedAuthorization('Bearer '+token(a)),true);
  assert.equal(f.auth(token(a)).managedTenant,true);
  assert.equal(f.auth(token(a),now+31*day),null);
  assert.throws(()=>f.open(),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.equal(f.auth(f.code),null,'enrollment proof is not an access credential');
  const stored=f.db.prepare('SELECT token_sha FROM gf_tenant_access').get();
  assert.deepEqual({...stored},{token_sha:sha(token(a))});
  assert.equal(JSON.stringify(f.run(token(a),'audit')).includes(f.code),false);
  assert.equal(JSON.stringify(f.run(token(a),'audit')).includes(token(a)),false);
});

test('member invitations are one-time, bounded, delegated, role-scoped and issue no readable secrets',t=>{
  const f=harness(t),owner=token(f.open()),other=token(f.open(f.otherCode));
  assert.throws(()=>f.run(owner,'invite',{userId:'reviewer-01',role:'provider'}),fails('BAD_INPUT'));
  assert.throws(()=>f.run(owner,'invite',{userId:'reviewer-01',role:'owner'}),fails('BAD_INPUT'));
  const a=f.run(owner,'invite',{userId:'reviewer-01',role:'reviewer',expiresInHours:1});
  assert.ok(a.inviteCode.startsWith('gfi_'));
  assert.equal(f.auth(a.inviteCode),null);
  assert.throws(()=>f.run(owner,'invite',{userId:'reviewer-01',role:'buyer'}),fails('TENANT_INVITE_EXISTS'));
  assert.throws(()=>f.run(other,'cancel_invite',{inviteId:a.invitation.id}),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.equal(JSON.stringify(f.run(owner,'list')).includes(a.inviteCode),false);
  assert.equal(JSON.stringify(f.run(owner,'audit')).includes(sha(a.inviteCode)),false);
  const reviewer=f.open(a.inviteCode);
  assert.deepEqual(reviewer.actor,{tenantId:'studio-one',userId:'reviewer-01',role:'reviewer'});
  assert.equal(isActiveRecipient(f.db,{tenantId:'studio-one',userId:'reviewer-01'}),true);
  assert.equal(isActiveRecipient(f.db,{tenantId:'studio-two',userId:'reviewer-01'}),false);
  assert.throws(()=>f.open(a.inviteCode),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.throws(()=>f.run(token(reviewer),'invite',{userId:'reader-02',role:'buyer'}),fails('TENANT_OWNER_REQUIRED'));
  assert.throws(()=>f.run(token(reviewer),'list'),fails('TENANT_OWNER_REQUIRED'));
  const cancelled=f.run(owner,'invite',{userId:'member-buyer',role:'buyer'});
  f.run(owner,'cancel_invite',{inviteId:cancelled.invitation.id});
  assert.throws(()=>f.open(cancelled.inviteCode),fails('TENANT_INVITE_UNAVAILABLE'));
  const expired=f.run(owner,'invite',{userId:'member-audit',role:'auditor',expiresInHours:1});
  assert.throws(()=>f.open(expired.inviteCode,now+3_600_000),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.equal(f.run(owner,'list',{},now+3_600_000).invitations.find(x=>x.id===expired.invitation.id).state,'EXPIRED');
});

test('atomic role updates, stale and cross-tenant denial, least usable owner and non-reusable identities',t=>{
  const f=harness(t,{allowOwnerDelegation:true}),owner=token(f.open()),other=token(f.open(f.otherCode));
  const remove=(as,userId,revision,at=now)=>f.run(as,'update_member',{userId,revision,operation:'REMOVE'},at);
  const add=(user,role)=>f.open(f.run(owner,'invite',{userId:user,role}).inviteCode);
  assert.throws(()=>remove(owner,'founder-one',1),fails('TENANT_LAST_OWNER'));
  assert.throws(()=>remove(owner,'founder-two',1),fails('TENANT_MEMBER_UNAVAILABLE'));
  const owner2=token(add('alternate-owner','owner')),worker=token(add('worker-01','worker'));
  assert.equal(f.run(owner,'update_member',{userId:'worker-01',revision:1,operation:'SET_ROLE',role:'reviewer'}).member.revision,2);
  assert.equal(f.auth(worker).role,'reviewer');
  assert.throws(()=>remove(owner,'worker-01',1),fails('TENANT_REVISION_CONFLICT'));
  assert.throws(()=>remove(other,'worker-01',2),fails('TENANT_MEMBER_UNAVAILABLE'));
  remove(owner,'worker-01',2);
  assert.equal(f.auth(worker),null);assert.equal(isActiveRecipient(f.db,{tenantId:'studio-one',userId:'worker-01'}),false);
  assert.throws(()=>f.run(owner,'invite',{userId:'worker-01',role:'auditor'}),fails('TENANT_MEMBER_EXISTS'));
  const outstanding=f.run(owner,'invite',{userId:'pending-01',role:'buyer'});
  remove(owner2,'founder-one',1);
  assert.equal(f.auth(owner),null);
  assert.throws(()=>f.open(outstanding.inviteCode),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.throws(()=>remove(owner2,'alternate-owner',1),fails('TENANT_LAST_OWNER'));
});

test('rotation closes only on proof of the new credential; expiration/abandonment does not revoke the old one',t=>{
  const f=harness(t),original=token(f.open());
  const pending=f.run(original,'rotate_access');
  assert.equal(f.auth(original).rotationPending,false);
  assert.equal(f.auth(token(pending)).rotationPending,true);
  assert.throws(()=>f.run(token(pending),'list'),fails('TENANT_ACCESS_UNAVAILABLE'));
  assert.throws(()=>f.run(original,'rotate_access'),fails('TENANT_ROTATION_PENDING'));
  const after=now+15*60_000;
  assert.equal(f.auth(token(pending),after),null);
  assert.ok(f.auth(original,after));
  const next=f.run(original,'rotate_access',{},after);
  assert.throws(()=>f.run(original,'confirm_access',{},after),fails('TENANT_ACCESS_UNAVAILABLE'));
  assert.equal(f.run(token(next),'confirm_access',{},after).rotated,true);
  assert.equal(f.auth(original,after),null);
  assert.equal(f.auth(token(next),after).rotationPending,false);
  assert.equal(JSON.stringify(f.run(token(next),'audit',{},after)).includes(token(next)),false);
});

test('an independently operator-vetted recovery is opt-in, single-use and cannot resurrect an old owner token',t=>{
  const f=harness(t),original=token(f.open());
  const recovery=newCode();
  f.config.recoveries=[{recoveryId:'recover-01',tenantId:'studio-one',userId:'founder-one',codeSha256:sha(recovery),validUntil:now+day,approved:true}];
  assert.throws(()=>f.open(recovery),fails('TENANT_INVITE_UNAVAILABLE'));
  f.config.allowOwnerRecovery=true;
  const priorPending=token(f.run(original,'rotate_access'));
  const restored=token(f.open(recovery));
  assert.equal(f.auth(original),null);assert.equal(f.auth(priorPending),null);
  assert.equal(f.auth(restored).role,'owner');assert.throws(()=>f.open(recovery),fails('TENANT_INVITE_UNAVAILABLE'));
});

test('scoped Studio enrollment does not issue professional access and an ineligible invitation is not consumed',t=>{
  const f=harness(t,{allowOwnerRecovery:true});
  const owner=token(f.open());
  const original=f.run(owner,'invite',{userId:'studio-buyer',role:'buyer'});
  const studioOptions={allowOwnerRecovery:false,acceptRole:role=>role!=='buyer'};
  assert.throws(()=>f.openMembership(original.inviteCode,studioOptions),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.equal(f.run(owner,'list').invitations[0].state,'PENDING');
  assert.equal(f.open(original.inviteCode).actor.role,'buyer','same code still works solely on the commercial lane');
  const reviewer=f.run(owner,'invite',{userId:'note-reviewer',role:'reviewer'});
  const m=f.openMembership(reviewer.inviteCode,studioOptions);
  assert.deepEqual(m.actor,{tenantId:'studio-one',userId:'note-reviewer',role:'reviewer'});
  assert.equal(m.memberEpoch,1);
  assert.equal(Object.hasOwn(m,'credential'),false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM gf_tenant_access WHERE user_id=?').get(m.actor.userId).n,0);
  assert.deepEqual(getActiveMembership(f.db,'studio-one','note-reviewer'),m);
  const recovery=newCode();
  f.config.recoveries=[{recoveryId:'pro-only',tenantId:'studio-one',userId:'founder-one',codeSha256:sha(recovery),validUntil:now+day,approved:true}];
  assert.throws(()=>f.openMembership(recovery,studioOptions),fails('TENANT_INVITE_UNAVAILABLE'));
  assert.equal(f.auth(owner).role,'owner');
  assert.equal(f.open(recovery).actor.role,'owner','professional-only recovery remains available and unchanged');
});
