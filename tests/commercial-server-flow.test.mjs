import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes,randomUUID,createHmac} from 'node:crypto';
import {canon} from '../apps/commercial-server/authority.mjs';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {hash} from '../packages/commercial-platform/index.mjs';
import {demoCandidates} from '../packages/greenlight/index.mjs';
import {runProbe} from '../packages/graybox/probe.mjs';
import {QUALITY_GATES} from '../packages/commercial-production/index.mjs';
import {collectBuild} from '../apps/control-plane/builds.mjs';
import {runTrustedJob} from '../packages/commercial-runner/index.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
async function availablePort(){
  const server=net.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const p=server.address().port; await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve())); return p;
}
for(const mode of ['delivery','market','revocation'])test('commercial HTTP: scoped Runner production and '+mode,{timeout:25000},async t=>{
  const folder=await mkdtemp(join(tmpdir(),'game-factory-commercial-'));
  const port=await availablePort(),uri='http://127.0.0.1:'+port;
  const specs=[['owner','owner'],['coder','operator'],['producer','reviewer'],['jury','reviewer'],['worker','worker'],['other','owner','second'],['other-peer','owner','second'],['processor','provider','payments-test']];
  const actors=Object.fromEntries(specs.map(([userId,role,tenantId='first'])=>[userId,{userId,role,tenantId,token:randomBytes(32).toString('base64url')}]));
  const identities=join(folder,'identities.json');
  await writeFile(identities,JSON.stringify({principals:Object.values(actors).map(({token,...p})=>({...p,tokenHash:hash(token)}))}),{mode:0o600});
  let child, log='';
  const authorityFile=join(folder,'authority.json');
  async function stop(){if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}}
  t.after(async()=>{await stop();await rm(folder,{recursive:true,force:true});});
  async function start(authority){
    await stop();
    if(authority)await writeFile(authorityFile,JSON.stringify(authority),{mode:0o600});
    child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,
      env:{...process.env,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:join(folder,'commercial.sqlite'),
      FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_COMMERCIAL_AUTHORITY:authority?authorityFile:'',FACTORY_VAULT_KEY:''},stdio:['ignore','pipe','pipe']});
    for(const pipe of [child.stdout,child.stderr])pipe.on('data',c=>log+=c);
    let health;
    for(let i=0;i<50;i++){
      try{health=await fetch(uri+'/commercial/health').then(r=>r.json());break;}
      catch{if(child.exitCode!==null)break;await new Promise(r=>setTimeout(r,55));}
    }
    assert.ok(health?.ok,log);assert.equal(health.capabilities.market,!!authority);
  }
  await start();
  async function send(user,action,body={},expected=200,code,key=randomUUID()){
    const response=await fetch(uri+'/commercial/api',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key,...user?{Authorization:'Bearer '+actors[user].token}:{}},body:JSON.stringify({action,body})});
    const out=await response.json(); assert.equal(response.status,expected,action+' '+JSON.stringify(out)+' '+log);
    if(code)assert.equal(out.error?.code,code);
    return out;
  }
  await send(null,'account.me',{},401,'AUTH_REQUIRED');
  assert.equal((await fetch(uri+'/storefront/api/listings')).status,404,'public catalog is off by default');
  assert.equal((await fetch(uri+'/commercial/enroll',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,404);
  assert.equal((await fetch(uri+'/commercial/client.test.mjs')).status,404,'test scripts are not served to clients');
  const [{buildSha256,sourceCommit,rulesetId}]=(await send('owner','account.templates')).templates;
  const archive=collectBuild(join(root,'packages/graybox'));assert.equal(archive.sha256,buildSha256);
  let {project}=await send('owner','production.intake',{batchId:'commercial-smoke',candidates:demoCandidates(),coderId:'coder'});
  const bodyForProject=()=>({projectId:project.id,revision:project.revision,versionId:project.versionId});
  assert.equal(project.candidateId,'candidate-b');
  await send('other','production.get',{projectId:project.id},404,'PRODUCTION_NOT_FOUND');
  const seed=314159, raw=runProbe(seed);
  const contexts=raw.comparisons.map(({scenario:id,expected})=>{
    const fixed=raw.outcomes.filter(o=>o.scenario===id).map(o=>({choice:o.action,progress:o.score,evidenceSha256:hash(JSON.stringify(o))}));
    return {id,seed:seed+(id==='B'?1:0),initialSha256:hash('local fixture '+id),controlsSha256:hash('same input budget '+id),
      expected,fixed,adaptive:{...fixed.find(o=>o.choice===expected),evidenceSha256:hash('adaptive fixture '+id)}};
  });
  // Evidence references are explicitly local test attestations, not proof of commercial quality.
  ({project}=await send('producer','production.graybox',{...bodyForProject(),proof:{artifactSha256:buildSha256,reference:'test-only:graybox replay',options:['direct','bank'],scenarios:contexts}}));
  ({project}=await send('producer','production.lock_ledger',{...bodyForProject(),ledger:{
    rulesetId,sourceCommit,objective:'到达对侧航点',unit:'完成距离',coreLoop:'识别局势→选择航路→验证后果',
    reference:'test-only:ledger',artifactSha256:buildSha256,mode:'ORIGINAL',
    seeds:[...contexts.map(c=>({seed:c.seed,scenario:c.id,initialSha256:c.initialSha256})),{seed:seed+2,scenario:'A',initialSha256:hash('smoke A3')}]
  }}));
  await send('owner','runner.register',{runnerId:'internal-probe',workerUserId:'worker'});
  const jobId='commercial-real-probe';
  await send('owner','runner.enqueue',{jobId,input:{kind:'graybox-probe',projectId:project.id,versionId:project.versionId,buildSha256,seed},trust:'builtin'});
  const {job}=await send('worker','runner.claim',{runnerId:'internal-probe'});
  const result=runTrustedJob(job);
  assert.ok(result.result?.evidence?.pass??result.evidence?.pass);
  await send('worker','runner.complete',{runnerId:'internal-probe',jobId,inputSha256:job.inputSha256,
    token:job.lease.token,epoch:job.lease.epoch,runnerEpoch:job.lease.runnerEpoch,result:result.result,resultSha256:result.resultSha256});
  ({project}=await send('coder','production.register_build',{...bodyForProject(),jobId}));
  assert.equal(project.state,'QUALITY_PENDING');assert.equal(project.buildSha256,buildSha256);
  const assessment={kind:'SCORED',evidenceSha256:hash('schema fixture for ten gates'),reference:'test-only:synthetic commercialization gates',
    reason:'集成测试夹具，不是终评或平台验收',scores:{depth:25,juice:21,flow:17,visual:23},
    gates:Object.fromEntries(QUALITY_GATES.map(key=>[key,{pass:true,evidenceSha256:hash('fixture '+key)}])),
    metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[2,3,4],randomNetProgress:[1,1,1]}};
  ({project}=await send('jury','production.quality',{...bodyForProject(),buildSha256,rulesetId,assessment}));
  ({project}=await send('owner','production.decide',{...bodyForProject(),qualityId:project.qualityId,buildSha256,rulesetId,decision:mode==='delivery'?'SELF_USE':'LISTING',subjectId:'first',reason:'测试批准，不是线上审批'}));
  if(mode!=='delivery'){
    const secretHex=randomBytes(32).toString('hex'), providerId='test-processor';
    const authority={marketEnabled:true,provider:{id:providerId,tenantId:'payments-test',secretHex},listing:{
      'test-listing':{projectId:project.id,rootId:project.id,buildSha256,sellerTenantId:'first',versionId:project.versionId,rulesetId,
        verdictId:project.qualityId,approvalId:project.approvalId,verdict:'PASS',approved:true,platformNative:true,rightsVerified:true,
        historyComplete:true,lineageCount:1,fullProjectGrants:0,grantSequence:0,ownerEpoch:project.ownerEpoch,projectRevision:project.revision,
        score:project.qualityTotal,sku:'A',scope:'Synthetic noncommercial fixture scope',codename:'测试代号',currency:'CNY',
        priceMinor:2000,commissionMinor:100,warrantyMinor:400,warrantyDays:60}
    }};
    const binding={tenantId:'first',ownerEpoch:project.ownerEpoch,projectId:project.id,versionId:project.versionId,buildSha256,rulesetId,
      qualityId:project.qualityId,approvalId:project.approvalId};
    const destination='local-market-fixture';
    authority.releaseEnabled=true;authority.marketDestination=destination;
    authority.releaseScopes=[{...binding,destination,scope:'MARKETPLACE',approved:true}];
    const kinds=['ARTWORK_RIGHTS','PROVIDER_SETTLEMENT'];
    authority.releaseEvidence=Object.fromEntries(kinds.map(kind=>['fixture-'+kind,{...binding,kind,destination,reference:'fixture-'+kind,
      digest:hash('local fixture '+kind),verified:true,issuerId:'fixture-authority',
      observedAt:Date.now()-1000,validUntil:Date.now()+600000}]));
    await start(authority);
    await send('owner','market.publish',{projectId:project.id,buildSha256,evidenceRef:'test-listing'},403,'MARKET_EVIDENCE_REQUIRED');
    const evidenceIds=[];
    for(const kind of kinds){
      const e=authority.releaseEvidence['fixture-'+kind];
      const {evidence}=await send('producer','release.recordEvidence',{projectId:project.id,versionId:project.versionId,buildSha256,
        kind,destination,reference:e.reference,digest:e.digest});
      evidenceIds.push(evidence.id);
    }
    let {release}=await send('coder','release.propose',{projectId:project.id,versionId:project.versionId,buildSha256,scope:'MARKETPLACE',destination,evidenceIds});
    ({release}=await send('jury','release.approve',{releaseId:release.id,revision:release.revision,reason:'Fixture independent approval'}));
    ({release}=await send('owner','release.approve',{releaseId:release.id,revision:release.revision,reason:'Fixture owner approval'}));
    assert.equal(release.eligible,true);
    const {listing}=await send('owner','market.publish',{projectId:project.id,buildSha256,evidenceRef:'test-listing'});
    authority.storefrontEnabled=true;
    authority.storefrontListings=[{...binding,listingId:listing.id,approved:true,validUntil:Date.now()+600000}];
    if(mode==='market'&&process.env.FACTORY_STOREFRONT_BROWSER==='1'){
      authority.buyerPreviewEnabled=true;authority.buyerPublicEnabled=true;
      authority.previewRights=[{listingId:listing.id,tenantId:'first',ownerEpoch:project.ownerEpoch,buildSha256,
        licensed:true,licenseSha256:hash('local-ui-preview-fixture'),reference:'test-clip',validUntil:Date.now()+600000}];
    }
    authority.buyers={'test-buyer':{approved:true,listingId:listing.id,buyerTenantId:'second',buildSha256,acceptsPriorFullProjectGrant:true}};
    await start(authority);
    const publicPath='/storefront/api/listings';
    const publicList=await fetch(uri+publicPath+'?q='+encodeURIComponent('测试')).then(r=>r.json());
    assert.deepEqual(publicList.listings.map(x=>x.id),[listing.id]);
    const publicCard=(await fetch(uri+publicPath+'/'+listing.id).then(r=>r.json())).listing;
    assert.equal(publicCard.priceMinor,2000);
    assert.equal(publicCard.codename,'测试代号');
    assert.ok(!Object.hasOwn(publicCard,'sellerTenantId')&&!Object.hasOwn(publicCard,'evidenceRef')&&!Object.hasOwn(publicCard,'packageSha256'));
    assert.equal((await fetch(uri+publicPath+'?limit=1&limit=2')).status,422);
    if(mode==='revocation'){
      await send('owner','release.revokeEvidence',{evidenceId:evidenceIds[0],reason:'Local fixture revoked before lock'});
      await send('other','market.lock',{listingId:listing.id,revision:listing.revision,evidenceRef:'test-buyer'},403,'MARKET_EVIDENCE_REQUIRED');
      assert.equal((await fetch(uri+publicPath+'/'+listing.id)).status,404,'a revocation must withdraw the public detail without a cache');
      return;
    }
    let order;
    if(process.env.FACTORY_STOREFRONT_BROWSER==='1'){
      const clip=await send('owner','buyerpreview.publish_clip',{listingId:listing.id,licenseRef:'test-clip'});
      assert.equal(clip.published,true);
      const {exerciseStorefront}=await import('../apps/commercial-console/storefront-browser-smoke.mjs');
      const ui=await exerciseStorefront({origin:uri,listingId:listing.id,codename:'测试代号',
        buyerToken:actors.other.token,otherToken:actors.owner.token,peerToken:actors['other-peer'].token,previewExpected:true,evidenceRef:'test-buyer'});
      assert.ok(ui?.order?.id,'the browser must complete a real lock in the fixture');
      const locked=await send('other','market.status',{orderId:ui.order.id});
      assert.equal(locked.history.filter(h=>h.type==='ORDER_LOCKED').length,1,'retry cannot create a second lock journal entry');
      ({order}=locked);
    }else{
      const {purchase}=await send('other','storefront.lock',{listingId:listing.id,revision:listing.revision,evidenceRef:'test-buyer'});
      assert.ok(!Object.hasOwn(purchase,'manifest')&&!Object.hasOwn(purchase,'sellerTenantId'),'storefront lock only returns safe projection');
      ({order}=await send('other','market.status',{orderId:purchase.id}));
    }
    assert.equal((await fetch(uri+publicPath+'/'+listing.id)).status,404);
    const buyerPurchases=await send('other','storefront.purchases',{});
    assert.equal(buyerPurchases.purchases[0].id,order.id);
    await send('other-peer','storefront.purchase',{orderId:order.id},404);
    await send('owner','storefront.purchase',{orderId:order.id},404);
    authority.contracts={'test-contract':{effective:true,permitsTransfer:true,orderId:order.id,manifestSha256:order.manifestSha256,
      buyerTenantId:'second',sellerTenantId:'first',buildSha256,contractId:'fixture-contract'}};
    await start(authority);
    const currentOrder={orderId:order.id,revision:order.revision};
    await send('other-peer','storefront.record_contract',{...currentOrder,evidenceRef:'test-contract'},404);
    const contracted=await send('other','storefront.record_contract',{...currentOrder,evidenceRef:'test-contract'});
    assert.equal(contracted.purchase.contractStatus,'EFFECTIVE');
    await send('other','storefront.request_payment',currentOrder,409);
    const paid=await send('other','storefront.request_payment',{orderId:order.id,revision:contracted.purchase.revision});
    assert.equal(paid.purchase.paymentStatus,'PENDING');
    assert.ok(!Object.hasOwn(paid,'instruction'));
    const {instructions}=await send('other','market.status',{orderId:order.id});
    assert.equal(instructions.length,1);
    const [instruction]=instructions;
    const pay={providerId,receiptId:'test-only-receipt',instructionId:instruction.id,orderId:order.id,kind:instruction.kind,result:'SUCCEEDED',amountMinor:instruction.amountMinor,currency:'CNY'};
    const signature=createHmac('sha256',Buffer.from(secretHex,'hex')).update('game-factory-v1\n').update(canon(pay)).digest('hex');
    await send('processor','market.receipt',{payload:pay,signature});
    ({order}=await send('owner','market.status',{orderId:order.id}));
    ({order}=await send('owner','market.confirm',{orderId:order.id,revision:order.revision}));
    const confirmed=await send('other','storefront.confirm_transfer',{orderId:order.id,revision:order.revision});
    assert.equal(confirmed.purchase.buyerConfirmed,true);
    ({order}=await send('other','market.status',{orderId:order.id}));
    ({order}=await send('owner','market.transfer',{orderId:order.id,revision:order.revision}));
    assert.equal(order.state,'MOVED');
    const verified=await send('other','production.get',{projectId:project.id});
    assert.equal(verified.project.tenantId,'second');assert.equal(verified.project.ownerEpoch,project.ownerEpoch+1);
    await send('owner','production.get',{projectId:project.id},404,'PRODUCTION_NOT_FOUND');
    return; // No actual payment or transfer outside this private test database.
  }
  assert.equal(project.state,'APPROVED_SELF');
  const scope={projectId:project.id,versionId:project.versionId,buildSha256};
  const {artifact}=await send('owner','delivery.register',{...scope,kind:'PLAYABLE_PACKAGE',filename:'switchlane-h5-manifest.json',sha256:archive.sha256,base64:Buffer.from(archive.manifest).toString('base64')});
  const {grant}=await send('owner','delivery.grant',{...scope,artifactId:artifact.id,recipientTenantId:'first',recipientUserId:'coder',purpose:'INTERNAL_REVIEW'});
  const {token}=await send('coder','delivery.ticket',{grantId:grant.id});
  assert.ok(token);
  await send('other','delivery.redeem',{token},403);
  const receipt=await send('coder','delivery.redeem',{token});
  assert.equal(hash(Buffer.from(receipt.artifact.base64,'base64')),buildSha256);
  await send('coder','delivery.redeem',{token},403);
  await send('owner','market.publish',{projectId:project.id,buildSha256,evidenceRef:'test'},403);
});
