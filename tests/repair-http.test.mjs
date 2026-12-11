import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {hash} from '../packages/commercial-platform/index.mjs';
import {demoCandidates} from '../packages/greenlight/index.mjs';
import {qualityGatesFor} from '../packages/commercial-production/index.mjs';
import {workOnce} from '../scripts/commercial-autoqa-once.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const configured=!!process.env.FACTORY_BROWSER_EXECUTABLE;
test('HTTP: run a signed browser failure, pin a real repair, then require a fresh independent review',{skip:!configured,timeout:90000},async t=>{
  const f=await mkdtemp(join(tmpdir(),'factory-repair-http-'));
  const net=http.createServer().listen(0,'127.0.0.1');
  await once(net,'listening');
  const port=net.address().port;await new Promise(resolve=>net.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const principals=[['owner','owner'],['coder','operator'],['gray','reviewer'],['ledger','reviewer'],['jury','reviewer'],['worker','worker'],['viewer','auditor']].map(([userId,role])=>
    ({userId,role,tenantId:'test-studio',token:randomBytes(32).toString('base64url')}));
  principals.push({userId:'outsider',role:'owner',tenantId:'other',token:randomBytes(32).toString('base64url')});
  const token=Object.fromEntries(principals.map(p=>[p.userId,p.token]));
  const ids=join(f,'ids.json'),privatePath=join(f,'build.pem'),authorityFile=join(f,'authority.json');
  const compiler=generateKeyPairSync('ed25519'),collector=generateKeyPairSync('ed25519');
  const keys={artifactKey:compiler.publicKey,captureKey:collector.privateKey};
  const authority={autoQaVerificationKey:collector.publicKey.export({type:'spki',format:'pem'})};
  await writeFile(ids,JSON.stringify({principals:principals.map(({token,...p})=>({...p,tokenHash:hash(token)}))}));
  await writeFile(privatePath,compiler.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  let proc=null,log='';
  async function stop(){if(proc&&proc.exitCode===null&&proc.signalCode===null){proc.kill();await once(proc,'exit');}}
  t.after(async()=>{await stop();await rm(f,{recursive:true,force:true});});
  async function start(){
    await writeFile(authorityFile,JSON.stringify(authority),{mode:0o600});
    proc=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,COMMERCIAL_PORT:String(port),
      FACTORY_COMMERCIAL_DB:join(f,'store.sqlite'),FACTORY_COMMERCIAL_AUTHORITY:authorityFile,FACTORY_COMMERCIAL_IDENTITIES:ids,FACTORY_BLUEPRINT_KEY_FILE:privatePath},stdio:['ignore','pipe','pipe']});
    for(const out of [proc.stdout,proc.stderr])out.on('data',x=>log+=x);
    for(let i=0;i<100;i++){try{if((await fetch(origin+'/commercial/health')).ok)return;}catch{}await new Promise(resolve=>setTimeout(resolve,25));}
    assert.fail('Server failed to boot '+log);
  }
  const rpc=async(actor,action,body,status=200,code,key=randomUUID())=>{
    const r=await fetch(origin+'/commercial/api',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token[actor],'idempotency-key':key},body:JSON.stringify({action,body})});
    const result=await r.json();
    assert.equal(r.status,status,action+': '+JSON.stringify(result).slice(0,1200)+' '+log);
    if(code)assert.equal(result.error?.code,code);
    return result;
  };
  await start();
  let {project:p}=await rpc('owner','production.intake',{batchId:'http-repair-intake',candidates:demoCandidates(),coderId:'coder'});
  const binding=()=>({projectId:p.id,versionId:p.versionId,revision:p.revision});
  const blueprint={schemaVersion:1,id:'small-route-budget',title:'配送路线',family:'route-choice',seed:1,
    rules:{rounds:8,startEnergy:4,maxEnergy:12,target:5,obstacleRate:60}};
  const {artifact}=await rpc('coder','blueprint.register',{...binding(),blueprint});
  const w=await rpc('coder','production.register_blueprint',{...binding(),artifactId:artifact.id});p=w.project;
  const comparisons=w.version.blueprint.automatedProof;
  ({project:p}=await rpc('gray','production.graybox',{...binding(),automatedEvidenceId:w.version.blueprint.automatedEvidenceId}));
  const ledger={rulesetId:artifact.rulesetId,sourceDigest:artifact.sourceDigest,objective:'在能量限制内完成包裹数',
    unit:'成功包裹',coreLoop:'按照当前路况选择直达或绕行并观察反馈',reference:'fixture-only:route-budget',artifactSha256:artifact.buildSha256,mode:'ORIGINAL',
    seeds:[1,2,3].map((seed,i)=>({seed,scenario:comparisons.scenarios[i%2].id,initialSha256:hash('seed:'+seed)}))};
  ({project:p}=await rpc('ledger','production.lock_ledger',{...binding(),ledger}));
  ({project:p}=await rpc('coder','production.register_build',{...binding(),artifactId:artifact.id}));
  const qa=await rpc('coder','autoqa.create',{...binding(),artifactId:artifact.id,buildSha256:artifact.buildSha256,rulesetId:artifact.rulesetId});
  const {id:runId}=qa.run;const projectId=p.id;
  await rpc('worker','autoqa.worker_input',{projectId,runId},403);
  authority.autoQaWorkerExports=[{approved:true,validUntil:Date.now()+600000,tenantId:p.tenantId,userId:'worker',runId,projectId,versionId:p.versionId,buildSha256:artifact.buildSha256}];
  await stop();await start();
  await rpc('viewer','autoqa.worker_input',{projectId,runId},403);
  const captured=await workOnce({origin,token:token.worker,projectId,runId,...keys,receiptFile:join(f,'capture.json')});
  assert.equal(captured.state,'REWORK_RECOMMENDED');
  const report=(await rpc('jury','autoqa.get',{projectId,runId})).run.report;
  assert.ok(report.failureCodes.includes('SKILL_NOT_COMPLETED'),JSON.stringify(report.failureCodes));
  const candidate=(await rpc('coder','repair.propose',{...binding(),runId})).proposal;
  assert.equal(candidate.status,'READY_FOR_NEW_REVIEW',JSON.stringify(candidate));
  const repairInput={...binding(),proposalId:candidate.id};
  await rpc('coder','repair.apply',repairInput,409,'REPAIR_NOT_AUTHORIZED');
  const assessment={kind:'SCORED',evidenceSha256:hash('synthetic-independent-review'),reference:'fixture-only:review',
    reason:'仅为端到端测试，基于签名回执验证失败不能跳过',scores:{depth:25,juice:21,flow:17,visual:23},
    gates:Object.fromEntries(qualityGatesFor({...ledger,qualityScope:'INTERNAL_H5'}).map(k=>[k,{pass:true,evidenceSha256:hash(k)}])),
    metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[4,4,4],randomNetProgress:[1,1,1]}};
  ({project:p}=await rpc('jury','production.quality',{...binding(),autoQaRunId:runId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,assessment}));
  assert.equal(p.state,'REWORK_REQUIRED');
  const startRepair={...binding(),proposalId:candidate.id},retryKey=randomUUID();
  const promoted=await rpc('coder','repair.apply',startRepair,200,undefined,retryKey);
  assert.deepEqual(await rpc('coder','repair.apply',startRepair,200,undefined,retryKey),promoted);
  assert.notEqual(promoted.project.versionId,p.versionId);
  assert.equal(promoted.project.state,'GRAYBOX_PENDING');
  assert.equal(promoted.project.approvalId,null);
  assert.notEqual(promoted.artifact.buildSha256,artifact.buildSha256);
  assert.deepEqual(promoted.lineage.seeds,[1,2,3]);
  assert.equal(promoted.artifact.sourceDigest,candidate.newSourceDigest);
  await rpc('outsider','repair.list',{projectId},404);
  await rpc('coder','repair.apply',startRepair,409);
  p=promoted.project;
  const newVersion=(await rpc('coder','production.get',{projectId})).version;
  ({project:p}=await rpc('gray','production.graybox',{...binding(),automatedEvidenceId:newVersion.blueprint.automatedEvidenceId}));
  const patchedLedger={...ledger,sourceDigest:promoted.artifact.sourceDigest,artifactSha256:promoted.artifact.buildSha256};
  await rpc('ledger','production.lock_ledger',{...binding(),ledger:{...patchedLedger,seeds:patchedLedger.seeds.map((v,i)=>i===0?{...v,seed:4}:v)}},409);
  ({project:p}=await rpc('ledger','production.lock_ledger',{...binding(),ledger:patchedLedger}));
  ({project:p}=await rpc('coder','production.register_build',{...binding(),artifactId:promoted.artifact.id}));
  const next=(await rpc('coder','autoqa.create',{...binding(),artifactId:promoted.artifact.id,buildSha256:p.buildSha256,rulesetId:p.rulesetId})).run;
  assert.deepEqual(next.plan.seeds,[1,2,3]);
  assert.equal(next.plan.audioRequired,true,'authorized repair must be recaptured with digital audio enabled');
  await rpc('jury','production.quality',{...binding(),autoQaRunId:runId,buildSha256:p.buildSha256,rulesetId:p.rulesetId,assessment},409);
});
