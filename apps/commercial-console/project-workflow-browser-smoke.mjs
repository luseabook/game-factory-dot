/** Chromium desk acceptance. Separate test compiler and capture keys, real local APIs and captured game renders. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {demoCandidates} from '../../packages/greenlight/index.mjs';
import {blueprintExamples,compileBlueprint} from '../../packages/blueprint-engine/index.mjs';
import {captureRun} from '../../packages/commercial-autoqa/browser.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const temp=await mkdtemp(join(tmpdir(),'commercial-project-workflow-'));
const sha=x=>createHash('sha256').update(x).digest('hex');
const actors=Object.fromEntries([['owner','owner','alpha'],['coder','operator','alpha'],['jury','reviewer','alpha'],['other','owner','beta']]
  .map(([userId,role,tenantId])=>[userId,{userId,role,tenantId,token:randomBytes(32).toString('base64url')}]));
let app,browser;
try{
  const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port,origin='http://127.0.0.1:'+port;
  await new Promise((ok,reject)=>socket.close(e=>e?reject(e):ok()));
  const identities=join(temp,'identities.json'),auth=join(temp,'authority.json'),keyPath=join(temp,'compiler.pem');
  const compiler=generateKeyPairSync('ed25519'),signer=generateKeyPairSync('ed25519');
  await Promise.all([
    writeFile(identities,JSON.stringify({principals:Object.values(actors).map(({token,...identity})=>({...identity,tokenHash:sha(token)}))}),{mode:0o600}),
    writeFile(auth,JSON.stringify({autoQaVerificationKey:signer.publicKey.export({type:'spki',format:'pem'})}),{mode:0o600}),
    writeFile(keyPath,compiler.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600}),
  ]);
  app=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{
    ...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:auth,
    FACTORY_COMMERCIAL_DB:join(temp,'state.sqlite'),FACTORY_BLUEPRINT_KEY_FILE:keyPath,FACTORY_VAULT_KEY:''
  }});
  let log='';for(const s of [app.stdout,app.stderr])s.on('data',c=>log=(log+c).slice(-6000));
  let ready;
  for(let i=0;i<70&&!ready;i++){
    try{ready=(await fetch(origin+'/commercial/health').then(r=>r.json())).ok;}catch{}
    if(!ready)await new Promise(r=>setTimeout(r,55));
  }
  assert.ok(ready,log);
  const act=async(actor,action,body={},expect=200)=>{
    const r=await fetch(origin+'/commercial/api',{method:'POST',headers:{Authorization:'Bearer '+actors[actor].token,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({action,body})});
    const data=await r.json();assert.equal(r.status,expect,action+' '+JSON.stringify(data).slice(0,400));return data;
  };
  const {project:at}=await act('owner','production.intake',{batchId:'workflow-ui-proof',candidates:demoCandidates(),coderId:'coder'});
  let p=at;
  const base=()=>({projectId:p.id,versionId:p.versionId,revision:p.revision});
  const bp=blueprintExamples['route-choice'];
  const pack=compileBlueprint(bp,{signingKey:compiler.privateKey});
  const {artifact}=await act('coder','blueprint.register',{...base(),blueprint:bp});
  let response=await act('coder','production.register_blueprint',{...base(),artifactId:artifact.id});
  p=response.project;
  const automatedEvidenceId=response.version.blueprint.automatedEvidenceId;
  assert.ok(automatedEvidenceId);
  response=await act('jury','production.graybox',{...base(),automatedEvidenceId});
  p=response.project;assert.equal(p.state,'LEDGER_PENDING');
  const [one,two]=response.version.graybox.proof.scenarios;
  ({project:p}=await act('jury','production.lock_ledger',{...base(),ledger:{
    rulesetId:artifact.rulesetId,sourceDigest:artifact.sourceDigest,objective:'在封闭情况下找到有效路线',unit:'完成距离',coreLoop:'看路线风险，再分配能量',
    reference:'local-fixture:spec',artifactSha256:artifact.buildSha256,mode:'ORIGINAL',qualityScope:'INTERNAL_H5',
    seeds:[{seed:197,scenario:one.id,initialSha256:one.initialSha256},{seed:198,scenario:two.id,initialSha256:two.initialSha256},
      {seed:199,scenario:one.id,initialSha256:sha('fixture baseline third seed')}],
  }}));
  ({project:p}=await act('coder','production.register_build',{...base(),artifactId:artifact.id}));
  assert.equal(p.state,'QUALITY_PENDING');
  const withAudio=process.env.FACTORY_PROJECT_WORKFLOW_AUDIO==='1';
  let {run}=await act('jury','autoqa.create',{...base(),artifactId:artifact.id,rulesetId:p.rulesetId,buildSha256:p.buildSha256,audioRequired:withAudio});
  const bound=await captureRun({plan:run.plan,artifact:pack,artifactVerificationKey:compiler.publicKey,captureSigningKey:signer.privateKey,
    onDiagnostic:d=>console.log('Capture diagnostic:',d)});
  assert.equal(bound.manifest.kind,'CHROMIUM_CAPTURE',JSON.stringify(bound.manifest.failure));
  ({run}=await act('jury','autoqa.submit',{projectId:p.id,runId:run.id,receipt:bound}));
  assert.ok(run.report.frameHashes.length>=18);
  await act('other','production.get',{projectId:p.id},404);

  const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
  browser=await chromium.launch({headless:true,...executablePath?{executablePath}:{}});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  const seen=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(r.url().endsWith('/commercial/api'))seen.push(r.postDataJSON()?.action);});
  await page.goto(origin+'/commercial/');
  await page.getByLabel('租户访问令牌',{exact:true}).fill(actors.jury.token);
  await page.locator('#login-button').click();
  const ui=page.locator('#project-workflow');
  const go=async key=>{
    const menu=page.locator('#menu-toggle');
    if(await menu.isVisible()&&await menu.getAttribute('aria-expanded')==='false')await menu.click();
    await page.locator('[data-pane="'+key+'"]').click();
  };
  async function themesAndWidths(selector){
    for(const mode of ['light','dark']){
      await page.evaluate(mode=>{document.documentElement.dataset.theme=mode;},mode);
      for(const width of [320,390,768,1280,1440]){
        await page.setViewportSize({width,height:844});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),mode+' overflow at '+width);
        assert.ok((await page.locator(selector).first().boundingBox())?.height>=44,mode+' under 44px at '+width);
      }
      const contrast=await page.evaluate(()=>{
        const style=getComputedStyle(document.documentElement);
        const L=hex=>{
          const c=hex.trim().slice(1).match(/../g).map(c=>Number.parseInt(c,16)/255)
            .map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
          return .2126*c[0]+.7152*c[1]+.0722*c[2];
        };
        return ['--text','--muted','--control-line','--focus','--danger','--warning'].map(f=>{
          const pair=[L(style.getPropertyValue(f)),L(style.getPropertyValue('--panel'))].sort((a,b)=>b-a);
          return (pair[0]+.05)/(pair[1]+.05);
        });
      });
      assert.ok(contrast.every((ratio,index)=>ratio>=(index===2||index===3?3:4.5)),mode+' contrast '+contrast.join(','));
    }
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
  }
  const home=page.locator('#workspace-home');
  await home.waitFor();
  const continueProject=home.locator('[data-home-work] [data-home-project="'+p.id+'"]');
  await continueProject.waitFor();
  assert.match(await home.locator('[data-home-work]').innerText(),/终评/,'reviewer sees the actual next checkpoint');
  assert.ok((await continueProject.boundingBox())?.height>=44,'the project action is touch friendly');
  const homeCapture=process.env.FACTORY_HOME_SCREENSHOT;
  if(homeCapture){
    const {dirname}=await import('node:path');
    await mkdir(dirname(homeCapture),{recursive:true});
    await page.setViewportSize({width:1440,height:900});
    await page.screenshot({path:homeCapture,animations:'disabled'});
    await page.setViewportSize({width:390,height:844});
  }
  await continueProject.click();
  assert.ok(!page.url().includes(p.id),'private project identifiers must not enter the URL');
  await ui.locator('[data-wf-title]').waitFor();
  assert.equal(await ui.locator('[aria-current=step] strong').innerText(),'终评');
  assert.equal(await ui.getByLabel('查看版本').inputValue(),p.versionId);
  assert.ok(!seen.some(x=>['production.quality','autoqa.submit','production.decide'].includes(x)));
  await ui.getByLabel('筛选项目').fill('abcdefgh-no-match');
  await ui.getByText('没有匹配的项目。').waitFor();
  await ui.getByLabel('筛选项目').fill('');
  await ui.locator('[data-wf-project]').click();
  await ui.locator('[data-wf-title]').waitFor();
  await page.waitForFunction(()=>{
    const el=document.querySelector('[data-wf-title]');if(!el||document.activeElement!==el)return false;
    const bounds=el.getBoundingClientRect();return bounds.top>=0&&bounds.bottom<=innerHeight;
  },null,{timeout:4500});
  assert.equal(await ui.locator('[aria-current=step] strong').innerText(),'终评');
  assert.equal(await ui.getByLabel('查看版本').inputValue(),p.versionId);
  await themesAndWidths('[data-wf-project]');
  await ui.getByRole('button',{name:'采证与终评',exact:true}).click();
  await ui.getByRole('button',{name:'查看采证',exact:true}).click();
  await ui.getByRole('heading',{name:'单关采证报告'}).waitFor();
  await ui.getByRole('button',{name:'核对并显示采集原件'}).click();
  await ui.getByRole('heading',{name:'已校验采集原件'}).waitFor();
  await ui.getByRole('img',{name:'种子 1 · 技巧 · 结算'}).first().scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>[...document.querySelectorAll('.wf-gallery img')].some(i=>i.naturalWidth===390));
  assert.equal(await ui.locator('.wf-gallery img').count(),18);
  if(withAudio){
    const sound=ui.getByRole('button',{name:'奖励触发',exact:true});
    await sound.click();
    await ui.getByRole('status').filter({hasText:/正在播放数字回路|片段播放结束/}).waitFor();
  }
  const path=process.env.FACTORY_PROJECT_WORKFLOW_SCREENSHOT;
  if(path){const {dirname}=await import('node:path');await mkdir(dirname(path),{recursive:true});await page.screenshot({path,fullPage:true});}
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),'no mobile horizontal overflow');
  const writes=seen.filter(a=>['production.quality','autoqa.submit','production.decide'].includes(a)).length;
  await ui.getByRole('button',{name:'打开独立终评表单',exact:true}).click();
  assert.equal(await page.locator('#command-select').inputValue(),'production.quality');
  assert.equal(await page.locator('#arg-projectId').inputValue(),p.id);
  assert.equal(await page.locator('#arg-versionId').inputValue(),p.versionId);
  assert.equal(await page.locator('#arg-buildSha256').inputValue(),p.buildSha256);
  assert.equal(await page.locator('#arg-autoQaRunId').inputValue(),run.id);
  assert.equal(seen.filter(a=>['production.quality','autoqa.submit','production.decide'].includes(a)).length,writes);
  await page.locator('#logout').click();
  await page.getByLabel('租户访问令牌',{exact:true}).fill(actors.other.token);await page.locator('#login-button').click();
  await page.locator('#authenticated').waitFor();
  await go('projects');
  await ui.getByText('此租户尚没有可查看的生产项目。').waitFor();
  assert.equal(await ui.locator('.wf-gallery img').count(),0);
  await go('ops');
  const ops=page.locator('#ops-dashboard');
  await page.locator('#ops-dashboard[data-state=ready]').waitFor();
  assert.ok(await ops.getByText(/有配置不代表节点在线/).count());
  await themesAndWidths('#ops-dashboard [data-ops-refresh]');
  await ops.getByRole('button',{name:'跳到对账'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'ops-title-market');
  await page.route(origin+'/commercial/api',async route=>{
    if(route.request().postDataJSON()?.action==='ops.summary')await route.fulfill({status:503,contentType:'application/json',body:'{"error":{"code":"TEST_NETWORK_FAILURE"}}'});
    else await route.continue();
  });
  await ops.getByRole('button',{name:'刷新运营记录'}).click();
  await ops.getByText(/下文仍是此前快照，可以刷新后核对/).waitFor();
  assert.ok(await ops.getByTestId('ops-market').isVisible());
  await page.unroute(origin+'/commercial/api');
  await ops.getByRole('button',{name:'刷新运营记录'}).click();
  await page.locator('#ops-dashboard[data-state=ready]').waitFor();
  assert.deepEqual(errors,[]);
  console.log('Commercial project desk: real Chromium capture → signed HTTP receipt → matched media → exact approval prefill; other tenant excluded.');
} finally {
  await browser?.close();
  if(app&&app.exitCode===null&&app.signalCode===null){app.kill();await once(app,'exit');}
  await rm(temp,{recursive:true,force:true});
}
