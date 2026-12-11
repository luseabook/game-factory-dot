import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {hash} from '../packages/commercial-platform/index.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));

test('real tenant enrollment, scope, and access rotation do not store credential replay',{timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gf-tenant-http-'));
  const socket=net.createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port,origin='http://127.0.0.1:'+port;
  await new Promise(resolve=>socket.close(resolve));
  const legacy=randomBytes(32).toString('base64url'),approved='gfr_'+randomBytes(32).toString('base64url');
  const collision='gfr_'+randomBytes(32).toString('base64url'),other='gfr_'+randomBytes(32).toString('base64url');
  const identities=join(dir,'identities.json'),authorityFile=join(dir,'authority.json'),dbFile=join(dir,'database.sqlite');
  const ws=(tenantId,ownerUserId,code)=>({tenantId,ownerUserId,workspaceName:tenantId==='managed-a'?'测试新工作室':'另一个测试工作室',
    enrollmentId:'start-'+tenantId,codeSha256:hash(code),validUntil:Date.now()+600000,approved:true});
  await writeFile(identities,JSON.stringify({principals:[{userId:'legacy-user',tenantId:'legacy-a',role:'owner',tokenHash:hash(legacy)}]}));
  await writeFile(authorityFile,JSON.stringify({tenants:{enabled:true,workspaces:[
    ws('managed-a','founder',approved),ws('legacy-a','untrusted',collision),ws('managed-b','second',other)
  ]}}));
  const child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,COMMERCIAL_PORT:String(port),
    FACTORY_COMMERCIAL_AUTHORITY:authorityFile,FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_DB:dbFile,FACTORY_VAULT_KEY:''},
    stdio:['ignore','pipe','pipe']});
  let output='',browser;
  for(const s of [child.stdout,child.stderr])s.on('data',c=>output+=c);
  t.after(async()=>{
    await browser?.close();
    if(child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}
    await rm(dir,{recursive:true,force:true});
  });
  let ready;
  for(let i=0;i<80;i++){
    try{ready=await fetch(origin+'/commercial/health').then(r=>r.json());if(ready?.ok)break;}catch{}
    await new Promise(r=>setTimeout(r,40));
  }
  assert.equal(ready?.capabilities?.tenantEnrollment,true,output);
  async function enroll(inviteCode,status=200,headers={}){
    const r=await fetch(origin+'/commercial/enroll',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({inviteCode})});
    assert.equal(r.status,status);return {status:r.status,packet:await r.json(),headers:r.headers};
  }
  async function rpc(token,action,body={},status=200,key=randomUUID()){
    const r=await fetch(origin+'/commercial/api',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token,'idempotency-key':key},
      body:JSON.stringify({action,body})});
    const packet=await r.json();assert.equal(r.status,status,action+' '+(packet.error?.code??''));return packet;
  }
  await enroll(collision,403);
  await enroll(approved,403,{Origin:'https://not-this-workbench.invalid'});
  await rpc(legacy,'tenants.list',{},403);
  const otherOwner=(await enroll(other)).packet.credential.token;
  let owner,invite,rotated;
  if(process.env.FACTORY_TENANT_BROWSER==='1'){
    const {chromium}=createRequire(import.meta.url)('playwright');
    const path=process.env.FACTORY_BROWSER_EXECUTABLE;
    browser=await chromium.launch({headless:true,...(path?{executablePath:path}:{})});
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    page.setDefaultTimeout(7500);
    const browserErrors=[];page.on('pageerror',err=>browserErrors.push(err.message));
    await page.goto(origin+'/commercial/');
    const entry=page.locator('#tenant-enrollment');
    await entry.locator('input[aria-label="一次性邀请码"]').fill(approved);
    await entry.getByRole('button',{name:'接受邀请',exact:true}).click();
    owner=await entry.locator('input[aria-label="访问令牌"]').inputValue();
    assert.match(owner,/^gft_/);
    const key='game-factory:commercial-token';
    await entry.getByRole('button',{name:'使用这个令牌登录',exact:true}).click();
    await page.locator('#authenticated').waitFor();
    assert.equal(await page.evaluate(k=>sessionStorage.getItem(k),key),null);
    const menu=page.locator('#menu-toggle');
    if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
    await page.locator('[data-pane="tenants"]').click();
    const panel=page.locator('#tenant-workspace');
    await panel.getByLabel('已核验的成员标识').fill('member-one');
    await panel.getByLabel('邀请角色',{exact:true}).selectOption('reviewer');
    const issue=panel.getByRole('button',{name:'生成单次邀请码',exact:true});
    await issue.click();
    const review=panel.getByRole('dialog');
    await review.waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute('data-tenant-cancel')),true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute('data-tenant-confirm')),true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute('data-tenant-cancel')),true);
    await page.keyboard.press('Escape');
    await review.waitFor({state:'hidden'});
    assert.equal(await issue.evaluate(e=>e===document.activeElement),true);
    assert.equal(await panel.getByLabel('已核验的成员标识').inputValue(),'member-one');
    await issue.click();await review.locator('[data-tenant-confirm]').click();
    invite=await panel.locator('input[aria-label="单次邀请码"]').inputValue();
    await panel.getByRole('button',{name:'收好并关闭',exact:true}).click();
    assert.equal(await panel.locator('input[aria-label="单次邀请码"]').count(),0);
    await panel.getByRole('button',{name:'轮换自己的访问令牌',exact:true}).click();
    await review.locator('[data-tenant-confirm]').click();
    rotated=await panel.locator('input[aria-label="待启用的新令牌"]').inputValue();
    await rpc(rotated,'account.me',{},403);
    await panel.getByRole('button',{name:'确认启用新令牌并登录',exact:true}).click();
    await page.locator('#account-summary').waitFor({state:'attached'});
    assert.match(await page.locator('#account-summary').textContent(),/founder/);
    await panel.getByRole('heading',{name:'当前成员',exact:true}).waitFor();
    assert.equal(await page.evaluate(k=>sessionStorage.getItem(k),key),null);
    await page.goto(origin+'/storefront/');
    await page.locator('#buyer-token').fill(rotated);
    await page.locator('#sign-in-submit').click();
    await page.locator('#verified-account').waitFor();
    assert.equal(await page.evaluate(k=>sessionStorage.getItem(k),key),null,'storefront must also keep managed credentials in memory only');
    assert.deepEqual(browserErrors,[]);
  }else{
    const opened=await enroll(approved);owner=opened.packet.credential.token;
    assert.equal(opened.headers.get('cache-control'),'no-store');
    const issued=await rpc(owner,'tenants.invite',{role:'reviewer',userId:'member-one'});invite=issued.inviteCode;
    const rotation=await rpc(owner,'tenants.rotate_access');rotated=rotation.credential.token;
    await rpc(rotated,'account.me',{},403);
    await rpc(rotated,'tenants.confirm_access');
  }
  await enroll(approved,403);
  await rpc(owner,'account.me',{},401);
  const accepted=(await enroll(invite)).packet;
  assert.equal(accepted.actor.role,'reviewer');
  assert.equal(accepted.actor.tenantId,'managed-a');
  await enroll(invite,403);
  await rpc(accepted.credential.token,'tenants.list',{},403);
  const managed=await rpc(rotated,'tenants.list');
  assert.ok(managed.members.some(m=>m.userId==='member-one'));
  const unrelated=await rpc(otherOwner,'tenants.list');
  assert.ok(!unrelated.members.some(m=>m.userId==='member-one'||m.userId==='founder'));
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try{
    assert.equal(db.prepare("SELECT count(*) AS n FROM commercial_receipt WHERE tenant='managed-a' AND (instr(body,?)>0 OR instr(body,?)>0)").get(invite,rotated).n,0);
  }finally{db.close();}
  assert.ok(!output.includes(invite)&&!output.includes(rotated));
});
