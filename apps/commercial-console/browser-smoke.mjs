/** Real Chromium smoke; all principals and balances are disposable local fixtures. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {demoCandidates} from '../../packages/greenlight/index.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const temp=await mkdtemp(join(tmpdir(),'commercial-ui-'));
let child,browser;
const sha=v=>createHash('sha256').update(v).digest('hex');
const token=randomBytes(32).toString('base64url');
const second=randomBytes(32).toString('base64url');
const errors=[];
try {
  const listener=createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port=listener.address().port,origin='http://127.0.0.1:'+port;
  await new Promise((done,reject)=>listener.close(e=>e?reject(e):done()));
  const identities=join(temp,'identities.json'),authority=join(temp,'authority.json');
  await writeFile(identities,JSON.stringify({principals:[
    {tokenHash:sha(token),role:'owner',userId:'fixture-owner',tenantId:'fixture-tenant'},
    {tokenHash:sha(second),role:'owner',userId:'other-owner',tenantId:'other-tenant'}
  ]}),{mode:0o600});
  await writeFile(authority,JSON.stringify({creditEnabled:true}),{mode:0o600});
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{
    ...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:authority,FACTORY_COMMERCIAL_DB:join(temp,'state.sqlite'),FACTORY_VAULT_KEY:''
  }});
  let log='';
  for(const pipe of [child.stdout,child.stderr])pipe.on('data',chunk=>log=(log+chunk).slice(-4000));
  let ready=false;
  for(let i=0;i<55;i++){
    try{ready=(await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(300)})).ok;if(ready)break;}catch{}
    await new Promise(done=>setTimeout(done,55));
  }
  assert.ok(ready,log);
  const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
  browser=await chromium.launch({headless:true,...executablePath?{executablePath}:{}});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(7000);
  page.on('pageerror',e=>errors.push(e.message));
  const actions=[];
  page.on('request',req=>{
    if(new URL(req.url()).pathname!=='/commercial/api'||req.method()!=='POST')return;
    const {action}=req.postDataJSON()||{};
    actions.push({action,key:req.headers()['idempotency-key']});
  });
  async function signIn(value){
    await page.getByLabel('租户访问令牌',{exact:true}).fill(value);
    await page.locator('#login-button').click();
    await page.locator('#authenticated').waitFor();
    assert.ok(!page.url().includes(value),'credentials stay out of URLs');
    assert.ok(!(await page.locator('body').innerText()).includes(value),'credentials stay out of UI');
  }
  async function command(id){await page.locator('#command-select').selectOption(id);}
  async function field(key,value){await page.locator('#arg-'+key).fill(value);}
  async function reviewAndSubmit(id){
    const before=actions.filter(a=>a.action===id).length;
    await page.locator('#review-command').click();
    await page.locator('#review').waitFor();
    assert.equal(actions.filter(a=>a.action===id).length,before,'review alone must not mutate');
    const done=page.waitForResponse(res=>new URL(res.url()).pathname==='/commercial/api'&&res.request().postDataJSON()?.action===id);
    await page.locator('#submit-review').click();
    const response=await done;
    assert.ok(response.ok(),'commercial action declined: '+await response.text());
    await page.locator('#review').waitFor({state:'hidden'});
    assert.ok(actions.findLast(a=>a.action===id)?.key,'commercial writes require a stable business key');
    return response.json();
  }
  await page.goto(origin+'/commercial/#production');
  await page.getByText('商业预生产',{exact:true}).waitFor();
  await signIn(token);
  if(!(await page.locator('#account-summary').isVisible()))await page.locator('.account-panel summary').click();
  await page.locator('#account-summary').getByText('租户 fixture-tenant',{exact:false}).waitFor();
  await command('production.intake');
  await field('batchId','browser-fixture-batch');
  await field('coderId','separate-fixture-coder');
  await field('candidates',JSON.stringify(demoCandidates()));
  const result=await reviewAndSubmit('production.intake');
  assert.equal(result.project.candidateId,'candidate-b');
  await page.locator('#records').getByText('折光航道',{exact:true}).first().waitFor();

  const jump=async pane=>{
    const menu=page.locator('#menu-toggle');
    if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')!=='true')await menu.click();
    await page.locator('[data-pane="'+pane+'"]').click();
  };
  await jump('billing');
  await command('billing.credit');
  await field('amount','30');await field('reference','browser-test-credit');
  const credited=await reviewAndSubmit('billing.credit');
  assert.equal(credited.available,30);
  await command('billing.reserve');
  await field('amount','7');await field('reference','browser-test-reserve');
  const reservation=await reviewAndSubmit('billing.reserve');
  assert.equal(reservation.balance.held,7);
  await command('billing.release');
  await field('reservationId',reservation.reservationId);
  assert.equal((await reviewAndSubmit('billing.release')).balance.available,30);

  const saveDir=process.env.FACTORY_SCREENSHOTS;
  if(saveDir){await mkdir(saveDir,{recursive:true});await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:resolve(saveDir,'commercial-console.png'),fullPage:true});}
  await jump('market');
  assert.ok(await page.locator('#command-select option[value="market.publish"]').isDisabled(),'market writes gated off without authority');
  await page.locator('#logout').click();
  await page.locator('#login').waitFor();
  assert.equal(await page.locator('#nav').isVisible(),false);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('game-factory:commercial-token')),null);
  await signIn(second);await jump('production');
  await page.locator('#records').getByText('获准的内置原型',{exact:true}).waitFor();
  await command('production.get');
  await field('projectId',result.project.id);
  const lookup=page.waitForResponse(res=>new URL(res.url()).pathname==='/commercial/api'&&res.request().postDataJSON()?.action==='production.get');
  await page.locator('#review-command').click();
  assert.equal((await lookup).status(),404,'different tenant cannot look up first tenant project');
  for(const width of [390,768,1440,1920]) {
    await page.setViewportSize({width,height:844});
    for(let i=0;i<2;i++){
      await page.locator('#theme').click();
      const dimensions=await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);
      assert.ok(dimensions[0]<=dimensions[1]+1,'console overflows at '+width);
    }
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({status:'COMMERCIAL_UI_PASS',browser:browser.version(),writes:4,otherTenantDenied:true,viewports:[390,768,1440,1920],themes:2,fixturesOnly:true}));
} finally{
  await browser?.close();
  if(child?.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}
  await rm(temp,{recursive:true,force:true});
}
