/** Chromium acceptance for signed blueprint intake and private preview, using disposable test principals. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {demoCandidates} from '../../packages/greenlight/index.mjs';
import {runProbe} from '../../packages/graybox/probe.mjs';
import {QUALITY_GATES} from '../../packages/commercial-production/index.mjs';
import {runTrustedJob} from '../../packages/commercial-runner/index.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const temp=await mkdtemp(join(tmpdir(),'commercial-extension-ui-'));
let child,browser;
const sha=value=>createHash('sha256').update(value).digest('hex');
const actors=Object.fromEntries([['owner','owner'],['coder','operator'],['producer','reviewer'],['jury','reviewer'],['worker','worker']].map(([userId,role])=>[userId,{userId,role,tenantId:'fixture-tenant',token:randomBytes(32).toString('base64url')}]));
const errors=[];
try{
  const listener=createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port=listener.address().port,origin='http://127.0.0.1:'+port;
  await new Promise((done,reject)=>listener.close(e=>e?reject(e):done()));
  const identities=join(temp,'identities.json'), keyFile=join(temp,'fixture.pem');
  await writeFile(identities,JSON.stringify({principals:Object.values(actors).map(({token,...identity})=>({...identity,tokenHash:sha(token)}))}),{mode:0o600});
  await writeFile(keyFile,generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,stdio:['ignore','pipe','pipe'],env:{
    ...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:'',FACTORY_COMMERCIAL_DB:join(temp,'state.sqlite'),FACTORY_BLUEPRINT_KEY_FILE:keyFile,FACTORY_VAULT_KEY:''
  }});
  let log='';
  for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>log=(log+chunk).slice(-4000));
  let healthy;
  for(let i=0;i<50;i++){
    try{healthy=await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(350)}).then(r=>r.json());if(healthy?.ok)break;}catch{}
    await new Promise(done=>setTimeout(done,60));
  }
  assert.ok(healthy?.ok,log);
  assert.equal(healthy.capabilities.blueprint,true);
  assert.equal(healthy.capabilities.stream,true);
  assert.equal(healthy.capabilities.release,false);
  const action=async(user,action,body={})=>{
    const response=await fetch(origin+'/commercial/api',{method:'POST',headers:{Authorization:'Bearer '+actors[user].token,'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({action,body})});
    const result=await response.json();
    assert.ok(response.ok,action+' '+JSON.stringify(result));
    return result;
  };
  const intake=async batchId=>(await action('owner','production.intake',{batchId,candidates:demoCandidates(),coderId:'coder'})).project;
  const blueprintProject=await intake('blueprint-ui-test');
  const template=(await action('owner','account.templates')).templates[0];
  const seed=314159,raw=runProbe(seed);
  let game=await intake('stream-ui-test');
  const project=()=>({projectId:game.id,versionId:game.versionId,revision:game.revision});
  const scenarios=raw.comparisons.map(({scenario:id,expected})=>{
    const fixed=raw.outcomes.filter(o=>o.scenario===id).map(o=>({choice:o.action,progress:o.score,evidenceSha256:sha(JSON.stringify(o))}));
    return {id,seed:seed+(id==='B'?1:0),initialSha256:sha('fixture '+id),controlsSha256:sha('same local budget '+id),
      expected,fixed,adaptive:{...fixed.find(o=>o.choice===expected),evidenceSha256:sha('fixture adaptive '+id)}};
  });
  ({project:game}=await action('producer','production.graybox',{...project(),proof:{artifactSha256:template.buildSha256,reference:'local:test-only prep',options:['direct','bank'],scenarios}}));
  ({project:game}=await action('producer','production.lock_ledger',{...project(),ledger:{
    rulesetId:template.rulesetId,sourceCommit:template.sourceCommit,objective:'对比两条路线',unit:'完成距离',coreLoop:'识别两个局势再选择路线',
    reference:'local:test-only ledger',artifactSha256:template.buildSha256,mode:'ORIGINAL',
    seeds:[...scenarios.map(({id,seed,initialSha256})=>({scenario:id,seed,initialSha256})),{seed:seed+2,scenario:'A',initialSha256:sha('A fixture seed 3')}]
  }}));
  await action('owner','runner.register',{runnerId:'ui-stream-node',workerUserId:'worker'});
  const jobId='stream-ui-job';
  await action('owner','runner.enqueue',{jobId,trust:'builtin',input:{kind:'graybox-probe',projectId:game.id,versionId:game.versionId,buildSha256:template.buildSha256,seed}});
  const {job}=await action('worker','runner.claim',{runnerId:'ui-stream-node'});
  const {result,resultSha256}=runTrustedJob(job);
  await action('worker','runner.complete',{runnerId:'ui-stream-node',jobId,inputSha256:job.inputSha256,token:job.lease.token,epoch:job.lease.epoch,runnerEpoch:job.lease.runnerEpoch,result,resultSha256});
  ({project:game}=await action('coder','production.register_build',{...project(),jobId}));
  ({project:game}=await action('jury','production.quality',{...project(),buildSha256:template.buildSha256,rulesetId:template.rulesetId,
    assessment:{kind:'SCORED',evidenceSha256:sha('private browser test gate'),reference:'local:test-only assessment',reason:'合成证据只用于验收私有 UI，不用于实际商业放行',
      scores:{depth:25,juice:21,flow:17,visual:23},gates:Object.fromEntries(QUALITY_GATES.map(key=>[key,{pass:true,evidenceSha256:sha(key+' test-only fixture')}])) ,
      metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[2,3,4],randomNetProgress:[1,1,1]}}
  }));
  assert.equal(game.state,'WAITING_PLAYTEST');

  const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
  browser=await chromium.launch({headless:true,...executablePath?{executablePath}:{}});
  const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(7500);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin+'/commercial/');
  await page.getByLabel('租户访问令牌',{exact:true}).fill(actors.owner.token);
  await page.locator('#login-button').click();
  await page.locator('#authenticated').waitFor();
  const fill=(key,value)=>page.locator('#arg-'+key).fill(String(value));
  const jump=async section=>{
    const toggle=page.locator('#menu-toggle');
    if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
    await page.locator('[data-pane="'+section+'"]').click();
  };
  const pick=async cmd=>page.locator('#command-select').selectOption(cmd);
  async function submit(cmd){
    await page.locator('#review-command').click();
    await page.locator('#review').waitFor();
    const waiting=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/commercial/api'&&r.request().postDataJSON()?.action===cmd);
    await page.locator('#submit-review').click();
    const response=await waiting;
    const packet=await response.json();
    assert.ok(response.ok(),cmd+' '+JSON.stringify(packet));
    await page.locator('#review').waitFor({state:'hidden'});
    return packet;
  }
  await jump('blueprint');await pick('blueprint.register');
  await fill('projectId',blueprintProject.id);await fill('versionId',blueprintProject.versionId);await fill('revision',blueprintProject.revision);
  const blueprint={schemaVersion:1,id:'browser-lane',title:'浏览器线路',family:'route-choice',seed:17,rules:{rounds:5,startEnergy:5,maxEnergy:10,target:3,obstacleRate:40}};
  await page.locator('#arg-blueprint').setInputFiles({name:'route.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(blueprint))});
  const {artifact}=await submit('blueprint.register');
  assert.equal(artifact.manifest.signature,undefined);
  assert.equal(artifact.signature.algorithm,'Ed25519');
  assert.match(artifact.buildSha256,/^[a-f0-9]{64}$/);
  assert.equal(typeof artifact.signature.value,'string');
  assert.equal((await page.locator('#records').innerText()).includes(artifact.signature.value),false);
  await jump('qa');await pick('autoqa.list');
  await fill('projectId',blueprintProject.id);
  const listingResponse=page.waitForResponse(r=>r.request().postDataJSON()?.action==='autoqa.list');
  await page.locator('#review-command').click();
  assert.deepEqual(await (await listingResponse).json(),{runs:[]});
  await jump('buyer');
  assert.equal(await page.locator('#command-select option[value="buyerpreview.open"]').isDisabled(),true);
  await page.locator('#buyer-screen').waitFor({state:'hidden'});
  await jump('projects');
  await page.locator('[data-wf-project="'+blueprintProject.id+'"]').click();
  await page.getByRole('button',{name:'绑定此蓝图',exact:true}).click();
  assert.equal(await page.locator('#command-select').inputValue(),'production.register_blueprint');
  assert.equal(await page.locator('#arg-projectId').inputValue(),blueprintProject.id);
  assert.equal(await page.locator('#arg-versionId').inputValue(),blueprintProject.versionId);
  assert.equal(await page.locator('#arg-artifactId').inputValue(),artifact.id);
  assert.equal(await page.locator('#review').isVisible(),false,'prefill may not auto-submit');
  const linked=await submit('production.register_blueprint');
  await page.locator('#back-to-project').click();
  await page.locator('[data-wf-title]').waitFor();
  await jump('ops');
  await page.locator('#ops-dashboard[data-state="ready"]').waitFor();
  assert.equal(await page.locator('#pane-grid').isVisible(),false);
  assert.equal(linked.project.revision,blueprintProject.revision+1);

  await jump('stream');await pick('stream.open');
  await fill('projectId',game.id);await fill('versionId',game.versionId);await fill('buildSha256',game.buildSha256);
  const {session}=await submit('stream.open');
  await page.locator('#stream-image').waitFor();
  assert.match(await page.locator('#stream-image').getAttribute('src'),/^data:image\/png;base64,/);
  await page.waitForFunction(()=>{const image=document.querySelector('#stream-image');return image?.complete&&image.naturalWidth>0;});
  await page.locator('#stream-direct').tap();
  await page.locator('#stream-result').getByText('完成目标',{exact:false}).waitFor();
  const folder=process.env.FACTORY_SCREENSHOTS;
  if(folder){await mkdir(folder,{recursive:true});await page.screenshot({path:resolve(folder,'commercial-private-preview.png'),fullPage:true});}
  const closed=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/commercial/api'&&r.request().postDataJSON()?.action==='stream.close');
  await jump('release');assert.ok((await closed).ok());
  await page.locator('#stream-player').waitFor({state:'hidden'});
  assert.equal(await page.locator('#stream-build').textContent(),'','navigation must clear prior tenant preview details');
  const status=await action('owner','stream.status',{sessionId:session.id});
  assert.equal(status.session.phase,'CLOSED');
  assert.equal(await page.locator('#command-select option[value="release.propose"]').isDisabled(),true);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({status:'COMMERCIAL_EXTENSIONS_UI_PASS',browser:browser.version(),signedArtifact:true,projectWorkflowPrefill:true,operatorDashboard:true,streamFrame:true,streamClosedOnNavigation:true,releaseUnconfiguredDenied:true,fixturesOnly:true}));
}finally{
  await browser?.close();
  if(child?.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}
  await rm(temp,{recursive:true,force:true});
}
