import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {hash} from '../packages/commercial-platform/index.mjs';
import {demoCandidates} from '../packages/greenlight/index.mjs';
import {qualityGatesFor} from '../packages/commercial-production/index.mjs';
import {blueprintExamples,campaignExample,simulateBlueprint,verifyArtifact} from '../packages/blueprint-engine/index.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const require=createRequire(import.meta.url);
async function port(){
  const server=http.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const result=server.address().port;await new Promise(resolve=>server.close(resolve));return result;
}

for(const isCampaign of [false,true])test(
  isCampaign?'HTTP: one frozen plan binds a whole signed campaign and rejects wrong or single-level capture':
    'non-demo proposal to signed playable build, contextual probe, independent review and audited export',{timeout:25000},async t=>{
  const d=await mkdtemp(join(tmpdir(),'gf-blueprint-'));
  const actors=Object.fromEntries([['owner','owner','studio'],['author','operator','studio'],['reviewer','reviewer','studio'],['jury','reviewer','studio'],['reader','operator','studio'],['other','owner','other']].map(([userId,role,tenantId])=>[userId,{userId,role,tenantId,token:randomBytes(32).toString('base64url')}]));
  const identities=join(d,'identities.json'),signFile=join(d,'build-signing.pem');
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  await writeFile(identities,JSON.stringify({principals:Object.values(actors).map(({token,...p})=>({...p,tokenHash:hash(token)}))}),{mode:0o600});
  await writeFile(signFile,privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600});
  const p=await port(),url='http://127.0.0.1:'+p;
  const proc=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,COMMERCIAL_PORT:String(p),FACTORY_COMMERCIAL_DB:join(d,'store.sqlite'),FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:'',FACTORY_BLUEPRINT_KEY_FILE:signFile},stdio:['ignore','pipe','pipe']});
  let log='';for(const pipe of [proc.stdout,proc.stderr])pipe.on('data',v=>log+=v);
  t.after(async()=>{if(proc.exitCode===null&&proc.signalCode===null){proc.kill();await once(proc,'exit');}await rm(d,{recursive:true,force:true});});
  let health;
  for(let i=0;i<60;i++){try{health=await fetch(url+'/commercial/health').then(r=>r.json());break;}catch{if(proc.exitCode!==null)break;await new Promise(r=>setTimeout(r,35));}}
  assert.equal(health?.capabilities.blueprint,true,log);
  async function post(user,action,body,status=200,code){
    const r=await fetch(url+'/commercial/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+actors[user].token,'Idempotency-Key':randomUUID()},body:JSON.stringify({action,body})});
    const x=await r.json();assert.equal(r.status,status,action+' '+JSON.stringify(x)+' '+log);if(code)assert.equal(x.error?.code,code);return x;
  }
  const candidates=demoCandidates().map(c=>c.id==='candidate-b'?{...c,id:'new-parcel-proposal',title:'夜间投递线'}:c);
  let {project}=await post('owner','production.intake',{batchId:'non-demo-batch',candidates,coderId:'author'});
  assert.equal(project.candidateId,'new-parcel-proposal');
  const bind=()=>({projectId:project.id,versionId:project.versionId,revision:project.revision});
  const spec=isCampaign?campaignExample():null;
  const bp=spec?.levels[0].blueprint??{...blueprintExamples['route-choice'],id:'night-parcels',title:'夜间投递线',seed:197};
  await post('author','blueprint.register',{...bind(),blueprint:{...bp,script:'not data'}},422,'BLUEPRINT_INVALID');
  const {plan}=await post('author','content.register',{...bind(),plan:{schemaVersion:1,candidateId:project.candidateId,title:spec?.title??bp.title,
    family:bp.family,objective:'控制能量，将包裹送达接收站',decisionHypothesis:'路线判断能影响投递成功率',
    levels:spec?spec.levels.map(({id,blueprint})=>({levelId:id,objective:'选取不碰障碍物的路线',blueprint})):[{levelId:'night-route',objective:'选取不碰障碍物的路线',blueprint:bp}]}});
  await post('other','content.get',{projectId:project.id,planId:plan.id},404);
  const {artifact}=await post('author','blueprint.register',{...bind(),contentPlanId:plan.id,...(isCampaign?{campaign:true}:{levelId:'night-route'})});
  assert.equal(artifact.provenance.sourceContent.planId,plan.id);
  assert.equal(artifact.manifest.title,spec?.title??bp.title);assert.ok(!Object.hasOwn(artifact,'files'));
  await post('other','blueprint.get',{projectId:project.id,artifactId:artifact.id},404,'NOT_FOUND');
  const linked=await post('author','production.register_blueprint',{...bind(),artifactId:artifact.id});
  project=linked.project;
  assert.ok(linked.version.blueprint.automatedEvidenceId);
  assert.equal(linked.version.blueprint.automatedProof.pass,true);
  const {project:g}=await post('reviewer','production.graybox',{...bind(),automatedEvidenceId:linked.version.blueprint.automatedEvidenceId});
  project=g;
  const observed=linked.version.blueprint.automatedProof.scenarios;
  const ledger={rulesetId:artifact.rulesetId,sourceDigest:artifact.sourceDigest,objective:'控制能量，将包裹送达接收站',unit:'投递计分',
    coreLoop:'看路线和电量，选择直达或绕行，读取结果',reference:'test-only:locked-blueprint-ledger',artifactSha256:artifact.buildSha256,mode:'ORIGINAL',
    seeds:[...observed.map(c=>({seed:c.seed,scenario:c.id,initialSha256:c.initialSha256})),{seed:909013,scenario:observed[0].id,initialSha256:hash('fixture third state')}]};
  ({project}=await post('reviewer','production.lock_ledger',{...bind(),ledger}));
  ({project}=await post('author','production.register_build',{...bind(),artifactId:artifact.id}));
  assert.equal(project.buildSha256,artifact.buildSha256);
  const assessment={kind:'SCORED',evidenceSha256:hash('test fixture internal QA'),reference:'test-only:internal quality assessment',
    reason:'合成终评夹具；不是目标玩家、商用授权或平台验收',scores:{depth:25,juice:21,flow:17,visual:23},
    gates:Object.fromEntries(qualityGatesFor({...ledger,qualityScope:'INTERNAL_H5'}).map(key=>[key,{pass:true,evidenceSha256:hash(key)}])),
    metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[2,3,4],randomNetProgress:[1,1,1]}};
  if(isCampaign){
    assert.equal(project.campaignSha256,artifact.manifest.campaign.sha256);
    const bounds={...bind(),buildSha256:artifact.buildSha256,artifactId:artifact.id,rulesetId:artifact.rulesetId};
    await post('author','autoqa.create',bounds,409,'AUTOQA_EVIDENCE_UNBOUND');
    await post('jury','production.quality',{...bounds,assessment},409);
    await post('other','campaign.create',bounds,404);
    const {run}=await post('author','campaign.create',bounds);
    assert.deepEqual(run.plan.levels.map(({id,seed})=>({id,seed})),spec.levels.map(({id,blueprint})=>({id,seed:blueprint.seed})));
    assert.equal(run.plan.sourceDigest,artifact.manifest.campaign.sha256);
    await post('other','campaign.get',{projectId:project.id,runId:run.id},404);
    await post('author','campaign.submit',{projectId:project.id,runId:run.id,receipt:{}},422,'CAMPAIGN_CAPTURE_UNVERIFIED');
    const again=await post('author','campaign.create',bounds);
    assert.equal(again.run.id,run.id);
    return;
  }
  ({project}=await post('jury','production.quality',{...bind(),buildSha256:artifact.buildSha256,rulesetId:artifact.rulesetId,assessment}));
  const decision={...bind(),qualityId:project.qualityId,buildSha256:artifact.buildSha256,rulesetId:artifact.rulesetId,reason:'内部集成测试'};
  await post('owner','production.decide',{...decision,decision:'LISTING'},409);
  ({project}=await post('owner','production.decide',{...decision,decision:'SELF_USE',subjectId:'studio'}));
  assert.equal(project.state,'APPROVED_SELF');
  const registration=await post('owner','blueprint.attach_delivery',{projectId:project.id,artifactId:artifact.id});
  const {grant}=await post('owner','delivery.grant',{projectId:project.id,versionId:project.versionId,buildSha256:artifact.buildSha256,artifactId:registration.artifact.id,recipientTenantId:'studio',recipientUserId:'reader',purpose:'INTERNAL_REVIEW'});
  const {token}=await post('reader','delivery.ticket',{grantId:grant.id});
  const {artifact:payload}=await post('reader','delivery.redeem',{token});
  assert.equal(hash(Buffer.from(payload.base64,'base64')),artifact.envelopeSha256);
  const wire=JSON.parse(Buffer.from(payload.base64,'base64').toString('utf8'));
  const files=Object.fromEntries(Object.entries(wire.files).map(([name,bytes])=>[name,Buffer.from(bytes,'base64')]));
  assert.ok(verifyArtifact({...wire,files},{verificationKey:publicKey}));
  if(process.env.FACTORY_BROWSER_EXECUTABLE){
    const {chromium}=require('playwright');
    const browser=await chromium.launch({executablePath:process.env.FACTORY_BROWSER_EXECUTABLE});
    const game=http.createServer((req,res)=>{
      const name=req.url==='/'?'index.html':req.url.slice(1);
      if(!Object.hasOwn(files,name))return res.writeHead(404).end();
      res.writeHead(200,{'Content-Type':{'index.html':'text/html; charset=utf-8','game.js':'text/javascript','style.css':'text/css'}[name]});
      return res.end(files[name]);
    });
    game.listen(0,'127.0.0.1');await once(game,'listening');
    try{
      const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
      const errors=[];page.on('pageerror',e=>errors.push(e.message));
      await page.goto('http://127.0.0.1:'+game.address().port);
      await page.getByTestId('blueprint-start').tap();
      const inputs=[];let current=simulateBlueprint(bp);
      while(!current.completed){
        const move=current.offer.blocked?'detour':'direct';
        await page.getByTestId('action-'+move).tap();inputs.push(move);current=simulateBlueprint(bp,{inputs});
      }
      const result=page.getByTestId('blueprint-result');await result.waitFor({state:'visible'});
      assert.equal(await result.getAttribute('data-score'),String(current.score));
      assert.equal(await result.getAttribute('data-won'),String(current.won));
      assert.deepEqual(errors,[]);
    }finally{await browser.close();await new Promise(resolve=>game.close(resolve));}
  }
});
