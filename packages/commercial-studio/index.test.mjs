import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as tenants from '../commercial-tenants/index.mjs';
import * as studio from './index.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
const newToken=()=>randomBytes(32).toString('base64url');
const root=fileURLToPath(new URL('../../',import.meta.url));
const day=86_400_000;
const op=(tenantId,ownerUserId,workspaceName,code,now)=>({enrollmentId:'new-'+tenantId,tenantId,ownerUserId,workspaceName,
  codeSha256:sha(code),validUntil:now+day,approved:true});
const link=(id,tenantId,userId,memberEpoch,code,now)=>({id,tenantId,userId,memberEpoch,codeSha256:sha(code),validUntil:now+day,approved:true});
const fail=(code,message,status)=>{throw Object.assign(Error(message),{code,status});};
const tx=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
const rejects=code=>e=>e.code===code;
function valueOf(setCookie){
  const part=setCookie?.split(';')[0],value=part?.split('=')[1];
  assert.ok(value?.length===43,'expected opaque cookie, no public token field');
  assert.equal(studio.readCookie(part),value);
  return {header:part,value};
}

test('hash-only session expires, is strictly parsed and follows the current managed member epoch',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('PRAGMA foreign_keys=ON');tenants.install(db);studio.install(db);
  const now=1_800_000_000_000, first='gfr_'+newToken(),resume='gfsr_'+newToken();
  const context={db,now,fail,tenants:{enabled:true,workspaces:[op('studio-test','owner-test','本地测试',first,now)]},
    studio:{enabled:true,accessLinks:[link('resume-1','studio-test','owner-test',1,resume,now)]},isReservedTenant:()=>false,isLegacyTenant:()=>false};
  const enrolled=tx(db,()=>studio.createSession(context,{inviteCode:first}));
  const {sessionValue,data}=enrolled;
  assert.equal(data.expiresAt-now,14*day);
  const header=studio.cookie(sessionValue);
  assert.ok(header.includes('Path=/studio/; Max-Age=1209600; HttpOnly; Secure; SameSite=Strict'));
  assert.equal(studio.readCookie(header.split(';')[0]+'; '+header.split(';')[0]),null,'reject ambiguous duplicates');
  assert.equal(db.prepare('SELECT session_hash FROM gf_studio_sessions').get().session_hash,sha(sessionValue));
  assert.ok(!JSON.stringify(data).includes(sessionValue));
  assert.equal(db.prepare('SELECT count(*) AS n FROM gf_tenant_access').get().n,0);
  assert.equal(studio.lookupSession({...context,now:data.expiresAt},sessionValue),null);
  assert.equal(studio.lookupSession({...context,studio:{enabled:false}},sessionValue),null);
  assert.equal(studio.lookupSession({...context,isLegacyTenant:()=>true},sessionValue),null);
  db.prepare('UPDATE gf_tenant_members SET epoch=epoch+1 WHERE tenant=? AND user_id=?').run('studio-test','owner-test');
  assert.equal(studio.lookupSession(context,sessionValue),null);
  assert.throws(()=>tx(db,()=>studio.createSession(context,{inviteCode:resume})),rejects('STUDIO_INVITE_UNAVAILABLE'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM gf_studio_reentry_used').get().n,0,'mismatched role epoch does not waste re-entry');
  const scoped=link('resume-1','studio-test','owner-test',2,resume,now);
  const again=tx(db,()=>studio.createSession({...context,studio:{enabled:true,accessLinks:[scoped]}},{inviteCode:resume}));
  assert.notEqual(again.sessionValue,sessionValue);
  tx(db,()=>studio.signOut(context,again.sessionValue));
  assert.equal(studio.lookupSession(context,again.sessionValue),null);
  assert.throws(()=>tx(db,()=>studio.createSession({...context,studio:{enabled:true,accessLinks:[scoped]}},{inviteCode:resume})),rejects('STUDIO_INVITE_UNAVAILABLE'));
});

test('roles stay tenant-scoped; re-entry keeps the different professional credential intact',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('PRAGMA foreign_keys=ON');tenants.install(db);studio.install(db);
  const now=1_800_000_000_000, initial='gfr_'+newToken(), resume='gfsr_'+newToken();
  const ctx={db,now,fail,tenants:{enabled:true,workspaces:[op('role-studio','founder','受控角色测试',initial,now)]},
    studio:{enabled:true,accessLinks:[link('founder-entry','role-studio','founder',1,resume,now)]},isReservedTenant:()=>false,isLegacyTenant:()=>false};
  const pro=tx(db,()=>tenants.enroll(ctx,{inviteCode:initial})).credential.token;
  const owner=tenants.authenticate(db,'Bearer '+pro,now,ctx.tenants);
  assert.equal(owner.role,'owner');
  const issue=(role,user)=>tx(db,()=>tenants.handle({...ctx,actor:owner},'tenants.invite',{userId:user,role})).inviteCode;
  const reviewerCode=issue('reviewer','reader-a'),auditorCode=issue('auditor','reader-b'),buyerCode=issue('buyer','reader-c');
  assert.throws(()=>tx(db,()=>studio.createSession(ctx,{inviteCode:buyerCode})),rejects('STUDIO_INVITE_UNAVAILABLE'));
  assert.equal(tx(db,()=>tenants.enroll(ctx,{inviteCode:buyerCode})).actor.role,'buyer');
  const ownerSession=tx(db,()=>studio.createSession(ctx,{inviteCode:resume}));
  assert.equal(tenants.authenticate(db,'Bearer '+pro,now,ctx.tenants).role,'owner','distinct Studio re-entry does not rotate professional bearer');
  const reviewer=tx(db,()=>studio.createSession(ctx,{inviteCode:reviewerCode}));
  const auditor=tx(db,()=>studio.createSession(ctx,{inviteCode:auditorCode}));
  assert.deepEqual(reviewer.data.capabilities,{createDraft:false,leaveFeedback:true});
  assert.deepEqual(auditor.data.capabilities,{createDraft:false,leaveFeedback:false});
  const call=(s,action,values)=>tx(db,()=>studio.handle(ctx,s.sessionValue,action,values));
  assert.throws(()=>call(reviewer,'create',{body:{templateId:'route-choice'}}),rejects('STUDIO_ROLE_REQUIRED'));
  const {draft}=call(ownerSession,'create',{body:{templateId:'route-choice'}});
  assert.equal(call(auditor,'detail',{id:draft.id}).draft.versionId,draft.versionId);
  const requested={id:draft.id,body:{versionId:draft.versionId,comment:'真实合成反馈'}};
  assert.throws(()=>call(auditor,'feedback',requested),rejects('STUDIO_ROLE_REQUIRED'));
  assert.equal(call(reviewer,'feedback',requested).feedback.rating,null);
  assert.equal(call(auditor,'detail',{id:draft.id}).draft.feedbackCount,1);
});

test('real HTTP Studio onboarding, exact playable version, idempotent private notes, re-entry and commercial separation', {timeout:25_000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gf-test-studio-')),dbFile=join(dir,'studio.sqlite'),authFile=join(dir,'authority.json'),idsFile=join(dir,'identity.json');
  const helper=newToken();
  await writeFile(idsFile,JSON.stringify({principals:[{tenantId:'legacy-helper',userId:'legacy-owner',role:'owner',tokenHash:sha(helper)}]}),{mode:0o600});
  const ready=createServer().listen(0,'127.0.0.1');await once(ready,'listening');
  const port=ready.address().port,origin='http://127.0.0.1:'+port;
  await new Promise((ok,no)=>ready.close(e=>e?no(e):ok()));
  let child,log='';
  async function stop(){if(child?.exitCode===null&&child?.signalCode===null){child.kill();await once(child,'exit');}}
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true});});
  async function start(settings){
    await stop();await writeFile(authFile,JSON.stringify(settings),{mode:0o600});
    child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,COMMERCIAL_PORT:String(port),
      FACTORY_COMMERCIAL_DB:dbFile,FACTORY_COMMERCIAL_IDENTITIES:idsFile,FACTORY_COMMERCIAL_AUTHORITY:authFile,
      FACTORY_BLUEPRINT_KEY_FILE:'',FACTORY_VAULT_KEY:'',FACTORY_STRIPE_WEBHOOK_ENABLED:'',FACTORY_INSTITUTION_WEBHOOK_ENABLED:''},stdio:['ignore','pipe','pipe']});
    for(const channel of [child.stdout,child.stderr])channel.on('data',chunk=>{log=(log+chunk).slice(-6000);});
    for(let i=0;i<100&&child.exitCode===null;i++){
      try{if((await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(500)})).ok)return;}catch{}
      await new Promise(ok=>setTimeout(ok,25));
    }
    assert.fail(log||'server not ready');
  }
  const req=(path,{method='GET',credential=null,body,key,headers={}}={})=>fetch(origin+path,{method,redirect:'manual',
    headers:{...(method!=='GET'?{Origin:origin}:{}),...(credential?{Cookie:credential}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),
      ...(key!==undefined?{'Idempotency-Key':key}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  async function answer(path,options,status=200,code){
    const r=await req(path,options),body=await r.json();
    assert.equal(r.status,status,`${path} ${body.error?.code??''} ${log}`);
    if(code)assert.equal(body.error?.code,code);
    return {r,body};
  }
  await start({studioEnabled:true,tenants:{enabled:false}});
  assert.equal((await req('/')).headers.get('location'),'/commercial/');
  await answer('/studio/api/session',{},404,'NOT_FOUND');
  assert.equal((await req('/studio/')).status,404);
  const first='gfr_'+newToken(),second='gfr_'+newToken(),returning='gfsr_'+newToken(),forbidden='gfr_'+newToken();
  const now=Date.now();
  await start({studioEnabled:true,tenants:{enabled:true,workspaces:[
    op('private-a','starter-a','合成工作室 A',first,now),op('private-b','starter-b','合成工作室 B',second,now),
    op('legacy-helper','bad-local-owner','不应碰撞',forbidden,now)]},studioAccessLinks:[link('readmit-a','private-a','starter-a',1,returning,now)]});
  assert.equal((await req('/')).headers.get('location'),'/studio/');
  const shell=await req('/studio/');assert.equal(shell.status,200);assert.match(shell.headers.get('content-security-policy'),/frame-src 'self'/u);
  assert.equal((await req('/studio/?inviteCode='+first)).headers.get('location'),'/studio/');
  assert.equal((await req('/studio/preview-private-source.mjs')).status,404);
  const session='/studio/api/session',drafts='/studio/api/drafts',templates='/studio/api/templates';
  await answer(session,{},401,'STUDIO_SESSION_REQUIRED');
  await answer(templates,{},401,'STUDIO_SESSION_REQUIRED');
  await answer(session,{method:'POST',body:{inviteCode:first},headers:{Origin:'http://localhost:'+port}},403,'FORBIDDEN');
  await answer(session,{method:'POST',body:{inviteCode:first},headers:{'Sec-Fetch-Site':'same-site'}},403,'FORBIDDEN');
  const absent=await fetch(origin+session,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({inviteCode:first})});
  assert.equal(absent.status,403);
  await answer(session,{method:'POST',body:{inviteCode:forbidden}},403,'STUDIO_INVITE_UNAVAILABLE');
  const enrollA=await answer(session,{method:'POST',body:{inviteCode:first}},201);
  const ca=valueOf(enrollA.r.headers.get('set-cookie'));
  assert.match(enrollA.r.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/u);
  assert.doesNotMatch(JSON.stringify(enrollA.body),/credential|sessionValue|cookie|gft_/u);
  assert.ok(!JSON.stringify(enrollA.body).includes(first)&&!JSON.stringify(enrollA.body).includes(ca.value));
  assert.deepEqual(enrollA.body.capabilities,{createDraft:true,leaveFeedback:true});
  await answer(session,{method:'POST',body:{inviteCode:first}},403,'STUDIO_INVITE_UNAVAILABLE');
  await answer(session,{method:'POST',credential:ca.header,body:{inviteCode:second}},409,'STUDIO_SIGN_OUT_REQUIRED');
  const enrollB=await answer(session,{method:'POST',body:{inviteCode:second}},201);
  const cb=valueOf(enrollB.r.headers.get('set-cookie'));
  assert.equal((await answer(session,{credential:ca.header})).body.tenant.name,'合成工作室 A');
  await answer(session,{credential:ca.header,headers:{'Sec-Fetch-Site':'cross-site'}},403,'FORBIDDEN');
  await answer('/commercial/api',{method:'POST',credential:ca.header,body:{action:'account.me',body:{}}},401,'AUTH_REQUIRED');
  await answer('/commercial/api',{method:'POST',headers:{Authorization:'Bearer '+ca.value},body:{action:'account.me',body:{}}},401,'AUTH_REQUIRED');
  const available=(await answer(templates,{credential:ca.header})).body.templates;
  assert.ok(available.length>=3);
  const chosen=available.find(x=>x.id==='route-choice');assert.equal(chosen.previewPath,'/studio/api/templates/route-choice/play');
  assert.equal((await req(chosen.previewPath)).status,401);
  const templateFrame=await req(chosen.previewPath,{credential:ca.header});
  assert.equal(templateFrame.status,200);assert.match(templateFrame.headers.get('content-security-policy'),/sandbox allow-scripts/u);
  assert.equal((await answer(drafts,{credential:ca.header})).body.drafts.length,0,'preview does not save');
  await answer(drafts,{method:'POST',credential:ca.header,body:{templateId:chosen.id,title:'输入检查',script:'arbitrary'}},422,'STUDIO_BAD_INPUT');
  const draftRequest={templateId:chosen.id,title:'合成草稿 · 远航',difficulty:'normal',theme:'ocean'},key=randomUUID();
  const {draft}= (await answer(drafts,{method:'POST',credential:ca.header,key,body:draftRequest},201)).body;
  assert.equal(draft.version,1);assert.equal(draft.feedbackCount,0);assert.equal(draft.theme,'ocean');assert.equal(draft.difficulty,'normal');
  const repeat=(await answer(drafts,{method:'POST',credential:ca.header,key,body:draftRequest},201)).body;
  assert.equal(repeat.draft.id,draft.id);assert.equal(repeat.draft.versionId,draft.versionId);
  await answer(drafts,{method:'POST',credential:ca.header,key,body:{...draftRequest,title:'不同操作'}},409,'STUDIO_IDEMPOTENCY_CONFLICT');
  const location=drafts+'/'+draft.id,feedback=location+'/feedback';
  assert.equal(draft.playPath,location+'/play');
  const archived=await req(draft.playPath,{credential:ca.header});
  assert.equal(archived.headers.get('cache-control'),'no-store');
  assert.match(archived.headers.get('content-security-policy'),/default-src 'none'; script-src 'sha256-.*; .*sandbox allow-scripts/u);
  assert.equal(sha(Buffer.from(await archived.arrayBuffer())),draft.sha256);
  await answer(location,{credential:cb.header},404,'STUDIO_DRAFT_NOT_FOUND');
  await answer(draft.playPath,{credential:cb.header},404,'STUDIO_DRAFT_NOT_FOUND');
  await answer(feedback,{method:'POST',credential:cb.header,body:{versionId:draft.versionId,comment:'越权样本'}},404,'STUDIO_DRAFT_NOT_FOUND');
  assert.equal((await answer(drafts,{credential:cb.header})).body.drafts.length,0);
  await answer(feedback,{method:'POST',credential:ca.header,body:{versionId:randomUUID(),rating:4,comment:'错版本'}},409,'STUDIO_VERSION_MISMATCH');
  await answer(feedback,{method:'POST',credential:ca.header,body:{versionId:draft.versionId,rating:'4',comment:'错误类型'}},422,'STUDIO_BAD_INPUT');
  const note={versionId:draft.versionId,comment:'路线易懂，下次请把障碍提示提前。'},noteKey=randomUUID();
  const out=(await answer(feedback,{method:'POST',credential:ca.header,key:noteKey,body:note},201)).body.feedback;
  assert.equal(out.rating,null);assert.equal(out.versionId,draft.versionId);
  assert.equal((await answer(feedback,{method:'POST',credential:ca.header,key:noteKey,body:{...note,rating:null}},201)).body.feedback.id,out.id);
  const closed=await answer(session,{method:'DELETE',credential:ca.header});assert.match(closed.r.headers.get('set-cookie'),/Max-Age=0/u);
  await answer(session,{credential:ca.header},401,'STUDIO_SESSION_REQUIRED');
  const readmitted=await answer(session,{method:'POST',body:{inviteCode:returning}},201);
  const updated=valueOf(readmitted.r.headers.get('set-cookie'));assert.notEqual(updated.value,ca.value);
  await answer(session,{method:'POST',body:{inviteCode:returning}},403,'STUDIO_INVITE_UNAVAILABLE');
  const persisted=(await answer(location,{credential:updated.header})).body.draft;
  assert.equal(persisted.feedbackCount,1);assert.equal(persisted.feedback[0].comment,note.comment);
  assert.equal(persisted.sha256,draft.sha256);
  assert.equal((await answer(drafts,{credential:updated.header})).body.drafts.length,1);
  const sql=new DatabaseSync(dbFile,{readOnly:true});
  try{
    for(const table of ['gf_tenant_access','gf_prod_projects','gf_prod_batches','market_orders','comm_wallet'])assert.equal(sql.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
    const sessions=sql.prepare('SELECT session_hash FROM gf_studio_sessions').all();
    assert.ok(sessions.some(x=>x.session_hash===sha(updated.value))&&!sessions.some(x=>x.session_hash===updated.value));
  }finally{sql.close();}
});
