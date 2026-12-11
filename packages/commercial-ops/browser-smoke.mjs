/** Uses the real commercial server, approved Chromium, and disposable local data only. */
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(join(tmpdir(),'factory-ops-ui-'));
const dbPath=join(dir,'fixture.sqlite');
const principals=[
  {token:randomBytes(32).toString('base64url'),tenantId:'studio-ops',userId:'operator-a',role:'operator'},
  {token:randomBytes(32).toString('base64url'),tenantId:'studio-other',userId:'auditor-b',role:'auditor'},
  {token:randomBytes(32).toString('base64url'),tenantId:'studio-ops',userId:'buyer-a',role:'buyer'}
];
let child,browser,log='';
try {
  const socket=createServer().listen(0,'127.0.0.1'); await once(socket,'listening');
  const port=socket.address().port,origin='http://127.0.0.1:'+port;
  await new Promise((ok,fail)=>socket.close(e=>e?fail(e):ok()));
  const identity=join(dir,'identities.json'),authority=join(dir,'authority.json');
  await writeFile(identity,JSON.stringify({principals:principals.map(({token,...p})=>({...p,
    tokenHash:createHash('sha256').update(token).digest('hex')}))}),{mode:0o600});
  await writeFile(authority,'{}',{mode:0o600});
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,
    COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:dbPath,FACTORY_COMMERCIAL_IDENTITIES:identity,FACTORY_COMMERCIAL_AUTHORITY:authority},stdio:['ignore','pipe','pipe']});
  for(const pipe of [child.stdout,child.stderr])pipe.on('data',bytes=>log=(log+bytes).slice(-4000));
  let ready=false;
  for(let n=0;n<90;n++){
    try{ready=(await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(250)})).ok;if(ready)break;}catch{}
    await new Promise(r=>setTimeout(r,45));
  }
  assert.ok(ready,log);
  const db=new DatabaseSync(dbPath);
  try{
    const now=Date.now();
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000; BEGIN IMMEDIATE');
    for(const [id,tenant] of [['studio-op','studio-ops'],['private-other','studio-other']]){
      db.prepare(`INSERT INTO iso_jobs(id,tenant,project,version,epoch,build,kind,input,input_hash,ref,pool,state,attempt,generation,
        worker,token_hash,leased_at,lease_until,event_time)
        VALUES(?,?,?,'v',1,'PRIVATE build','H5_BUILD','PRIVATE INPUT','PRIVATE SHA',?,'paused-pool','LEASED',1,1,'PRIVATE person','PRIVATE token',?,?,?)`)
        .run('job-'+id,tenant,'project-'+id,'ref-'+id,now-70000,now-1000,now-70000);
      db.prepare(`INSERT INTO iso_events(job,tenant,at,event,actor,metadata) VALUES(?,?,?,'LEASED','PRIVATE actor','PRIVATE proof')`)
        .run('job-'+id,tenant,now-70000);
      db.prepare('INSERT INTO commercial_runner_nodes VALUES(?,?,?,1,1,?)').run(tenant,'node-'+id,'PRIVATE worker',now-9999);
      db.prepare("INSERT INTO market_listings VALUES (?,?,?,'LOCKED',1,'{}')").run('listing-'+id,id,tenant);
      db.prepare("INSERT INTO market_orders VALUES (?,?,?,?, 'HELD',1,?)")
        .run('order-'+id,'listing-'+id,tenant,'not-exposed',JSON.stringify({dispute:{at:now,reason:'PRIVATE dispute'}}));
      db.prepare("INSERT INTO market_instructions VALUES (?,?, 'COLLECT','PENDING',?)")
        .run('instruction-'+id,'order-'+id,JSON.stringify({providerId:'private-custody',createdAt:now-50,currency:'CNY',amountMinor:345000}));
      db.prepare("INSERT INTO institution_settlement_attempts VALUES(?,'private-custody','STAGING',?, '{}', ?)")
        .run('instruction-'+id,'PRIVATE operation '+id,now-20);
    }
    db.exec('COMMIT');
  }finally{db.close();}
  browser=await chromium.launch({headless:true,...process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{}});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const pageErrors=[];
  page.on('pageerror',e=>pageErrors.push(e.message));
  const apiOps=[];
  page.on('request',req=>{
    if(req.method()==='POST'&&new URL(req.url()).pathname==='/commercial/api'&&req.postDataJSON()?.action==='ops.summary')
      apiOps.push(req.headers()['idempotency-key']);
  });
  async function login(principal){
    await page.locator('#token').fill(principal.token);
    await page.locator('#login-button').click();
    await page.locator('#authenticated').waitFor({state:'visible'});
  }
  async function openOps(){
    const menu=page.locator('#menu-toggle');
    if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
    await page.locator('[data-pane=ops]').click();
  }
  async function apiAs(principal,body={}){
    const response=await page.request.post(origin+'/commercial/api',{headers:{Authorization:'Bearer '+principal.token},data:{action:'ops.summary',body}});
    return [response.status(),await response.json()];
  }
  await page.goto(origin+'/commercial/');
  await login(principals[0]);
  await openOps();
  const dash=page.locator('#ops-dashboard');
  await page.locator('#ops-dashboard[data-state=ready]').waitFor();
  assert.match(await dash.getByTestId('ops-pools').innerText(),/没有在线探测/);
  assert.match(await dash.getByTestId('ops-runners').innerText(),/node-studio-op/);
  assert.match(await dash.getByTestId('ops-exceptions').innerText(),/租约已过期/);
  assert.match(await dash.getByTestId('ops-market').innerText(),/instruction-studio-op.*派发结果未确认/s);
  assert.match(await dash.getByTestId('ops-market').innerText(),/交易路径当前未开放/);
  assert.doesNotMatch(await dash.innerText(),/PRIVATE|private-other|private-custody|not-exposed/);
  assert.equal(apiOps.length,1);
  assert.ok(apiOps.every(x=>x===undefined));
  const [http,op]=await apiAs(principals[0]);
  assert.equal(http,200);assert.equal(op.reconciliation.activeCount,1);
  assert.doesNotMatch(JSON.stringify(op),/PRIVATE|private-other|private-custody|not-exposed/);
  assert.equal((await apiAs(principals[0],{tenantId:'studio-other'}))[0],422);
  await page.setViewportSize({width:390,height:844});
  await dash.getByRole('button',{name:'跳到对账',exact:true}).click();
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'ops-title-market');
  assert.equal(await dash.evaluate(e=>e.scrollWidth<=Math.ceil(e.getBoundingClientRect().width)),true);
  await page.locator('#reload-pane').click();
  await page.locator('#ops-dashboard[data-state=ready]').waitFor();
  assert.equal(apiOps.length,2);
  if(process.env.FACTORY_OPS_SCREENSHOT)await page.screenshot({path:resolve(process.env.FACTORY_OPS_SCREENSHOT),fullPage:true});
  await page.locator('#logout').click();
  assert.equal(await dash.innerText(),'');
  await login(principals[1]);
  await openOps();
  await page.locator('#ops-dashboard[data-state=ready]').waitFor();
  assert.match(await dash.innerText(),/instruction-private-other/);
  assert.doesNotMatch(await dash.innerText(),/instruction-studio-op/);
  await page.locator('#logout').click();
  await login(principals[2]);
  await openOps();
  assert.match(await dash.innerText(),/没有运营看板访问权限/);
  assert.equal((await apiAs(principals[2]))[0],403);
  assert.equal(apiOps.length,3,'unauthorized pane open does not fetch any operations snapshot');
  assert.deepEqual(pageErrors,[]);
  console.log('Operations Chromium smoke passed: tenant read isolation, no secrets, responsive jump links, refresh, and role denial.');
}finally{
  if(browser)await browser.close();
  if(child&&child.exitCode===null){child.kill('SIGTERM');await once(child,'exit').catch(()=>{});}
  await rm(dir,{recursive:true,force:true});
}
