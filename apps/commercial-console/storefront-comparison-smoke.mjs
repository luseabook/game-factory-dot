import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {demoCandidates} from '../../packages/greenlight/index.mjs';
import {blueprintExamples} from '../../packages/blueprint-engine/index.mjs';
import {runProbe} from '../../packages/graybox/probe.mjs';
import {runTrustedJob} from '../../packages/commercial-runner/index.mjs';
import {QUALITY_GATES} from '../../packages/commercial-production/index.mjs';

// Test only: real local control plane, separate disposable DB; no real sales,
// money, provider calls, licenses or personal source. All attestations synthetic.
const dir=await mkdtemp(join(tmpdir(),'game-factory-local-market-'));
const root=fileURLToPath(new URL('../../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const hash=x=>createHash('sha256').update(x).digest('hex');
const seller='synthetic-seller',buyer='synthetic-buyer';
const people=Object.fromEntries([['owner','owner'],['author','operator'],['producer','reviewer'],['jury','reviewer'],['runner','worker'],['reader','auditor'],['buyer','buyer',buyer]].map(([userId,role,tenantId=seller])=>[userId,{userId,role,tenantId,token:randomBytes(32).toString('base64url')}]));
const one='海图航线',two='夜港投递';
const proof='synthetic-eligible-buyer-only-for-a';
const identityFile=join(dir,'ids.json'), authorityFile=join(dir,'authority.json'), keyFile=join(dir,'signing.pem');
const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
const port=socket.address().port,origin='http://127.0.0.1:'+port;
await new Promise((ok,fail)=>socket.close(err=>err?fail(err):ok()));
let child,browser,log='';
const r=()=>new Promise(ok=>setTimeout(ok,35));
const screenshot=async(page,name)=>{
  if(!process.env.FACTORY_SCREENSHOTS)return;
  const folder=resolve(process.env.FACTORY_SCREENSHOTS);await mkdir(folder,{recursive:true});
  await page.screenshot({path:join(folder,name+'.png'),animations:'disabled'});
};
const bodyFor=p=>({projectId:p.id,versionId:p.versionId,revision:p.revision});
const qualityFor=(p,suffix)=>({kind:'SCORED',evidenceSha256:hash('fixture assessment '+suffix),reference:'test-only:synthetic certification',
  reason:'仅为本地合成挂牌夹具，不是真实商用资质、质量或权属证明',scores:{depth:25,juice:21,flow:17,visual:23},
  gates:Object.fromEntries(QUALITY_GATES.map(k=>[k,{pass:true,evidenceSha256:hash(p.id+k)}])),
  metrics:{idleWins:0,firstRewardSeconds:8,skillNetProgress:[2,3,4],randomNetProgress:[1,1,1]}});
async function stop(){if(child?.exitCode===null&&child?.signalCode===null){child.kill();await once(child,'exit');}}
async function start(config={}){
  await stop();await writeFile(authorityFile,JSON.stringify(config),{mode:0o600});
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{cwd:root,env:{...process.env,COMMERCIAL_PORT:String(port),
    FACTORY_COMMERCIAL_IDENTITIES:identityFile,FACTORY_COMMERCIAL_AUTHORITY:authorityFile,FACTORY_BLUEPRINT_KEY_FILE:keyFile,
    FACTORY_COMMERCIAL_DB:join(dir,'local-state.sqlite'),FACTORY_VAULT_KEY:'',FACTORY_STRIPE_WEBHOOK_ENABLED:'',FACTORY_INSTITUTION_WEBHOOK_ENABLED:''},
    stdio:['ignore','pipe','pipe']});
  for(const channel of [child.stdout,child.stderr])channel.on('data',line=>{log=(log+line).slice(-6000);});
  for(let i=0;i<120&&child.exitCode===null;i++){
    try{if((await fetch(origin+'/commercial/health',{signal:AbortSignal.timeout(500)})).ok)return;}catch{}
    await r();
  }
  throw Error('Disposable storefront did not start: '+log);
}
async function post(who,action,body={},status=200){
  const res=await fetch(origin+'/commercial/api',{method:'POST',headers:{Authorization:'Bearer '+people[who].token,
    'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({action,body})});
  const value=await res.json();assert.equal(res.status,status,action+' '+(value.error?.code??'')+' '+log);return value;
}
async function approve(p,suffix){
  const {buildSha256,rulesetId}=p;
  ({project:p}=await post('jury','production.quality',{...bodyFor(p),buildSha256,rulesetId,assessment:qualityFor(p,suffix)}));
  ({project:p}=await post('owner','production.decide',{...bodyFor(p),qualityId:p.qualityId,buildSha256,rulesetId,
    decision:'LISTING',reason:'本地合成挂牌测试，不做真实发布'}));
  assert.equal(p.state,'APPROVED_LISTING');return p;
}
async function makeKnownBuild(){
  let {project:p}=await post('owner','production.intake',{batchId:'local-prototype-a',candidates:demoCandidates(),coderId:'author'});
  const [{buildSha256,sourceCommit,rulesetId}]=(await post('owner','account.templates')).templates;
  const seed=314159, result=runProbe(seed);
  const contexts=result.comparisons.map(({scenario:id,expected})=>{
    const fixed=result.outcomes.filter(o=>o.scenario===id).map(o=>({choice:o.action,progress:o.score,evidenceSha256:hash(JSON.stringify(o))}));
    return {id,seed:seed+(id==='B'?1:0),initialSha256:hash('fixture '+id),controlsSha256:hash('same input budget '+id),expected,
      fixed,adaptive:{...fixed.find(o=>o.choice===expected),evidenceSha256:hash('adaptive '+id)}};
  });
  ({project:p}=await post('producer','production.graybox',{...bodyFor(p),proof:{artifactSha256:buildSha256,reference:'test-only:trusted prototype probe',options:['direct','bank'],scenarios:contexts}}));
  ({project:p}=await post('producer','production.lock_ledger',{...bodyFor(p),ledger:{rulesetId,sourceCommit,objective:'达到对侧航点',unit:'航点',
    coreLoop:'观察局势并选路线',reference:'test-only:prototype ledger',artifactSha256:buildSha256,mode:'ORIGINAL',
    seeds:[...contexts.map(c=>({seed:c.seed,scenario:c.id,initialSha256:c.initialSha256})),{seed:314170,scenario:'A',initialSha256:hash('third')}]}}));
  await post('owner','runner.register',{runnerId:'local-probe',workerUserId:'runner'});
  const jobId='local-market-graybox';
  await post('owner','runner.enqueue',{jobId,input:{kind:'graybox-probe',projectId:p.id,versionId:p.versionId,buildSha256,seed},trust:'builtin'});
  const {job}=await post('runner','runner.claim',{runnerId:'local-probe'});
  const captured=runTrustedJob(job);
  assert.equal(captured.result?.evidence?.pass??captured.result?.pass,true);
  await post('runner','runner.complete',{runnerId:'local-probe',jobId,inputSha256:job.inputSha256,token:job.lease.token,epoch:job.lease.epoch,
    runnerEpoch:job.lease.runnerEpoch,result:captured.result,resultSha256:captured.resultSha256});
  ({project:p}=await post('author','production.register_build',{...bodyFor(p),jobId}));
  return approve(p,'A');
}
async function makeSecondBuild(){
  const candidates=demoCandidates().map(c=>c.id==='candidate-b'?{...c,id:'synthetic-night-route',title:two}:c);
  let {project:p}=await post('owner','production.intake',{batchId:'local-prototype-b',candidates,coderId:'author'});
  const draft={...blueprintExamples['route-choice'],id:'synthetic-night-parcel',title:two,seed:197};
  const {artifact}=await post('author','blueprint.register',{...bodyFor(p),blueprint:draft});
  const linked=await post('author','production.register_blueprint',{...bodyFor(p),artifactId:artifact.id});p=linked.project;
  const art=linked.version.blueprint;
  ({project:p}=await post('producer','production.graybox',{...bodyFor(p),automatedEvidenceId:art.automatedEvidenceId}));
  const {rulesetId,sourceDigest,buildSha256}=artifact,scenes=art.automatedProof.scenarios;
  ({project:p}=await post('producer','production.lock_ledger',{...bodyFor(p),ledger:{rulesetId,sourceDigest,objective:'将包裹送到接收站',unit:'包裹',
    coreLoop:'判断路况，保留电量并完成投递',reference:'test-only:night parcel ledger',artifactSha256:buildSha256,mode:'ORIGINAL',qualityScope:'COMMERCIAL_REVIEW',
    seeds:[...scenes.map(({seed,id,initialSha256})=>({seed,scenario:id,initialSha256})),
      {seed:90901,scenario:scenes[0].id,initialSha256:hash('third night condition')}]}}));
  ({project:p}=await post('author','production.register_build',{...bodyFor(p),artifactId:artifact.id}));
  return approve(p,'B');
}
const binding=p=>({tenantId:seller,ownerEpoch:p.ownerEpoch,projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,
  rulesetId:p.rulesetId,qualityId:p.qualityId,approvalId:p.approvalId});
const destination='local-synthetic-market';
const kinds=['ARTWORK_RIGHTS','PROVIDER_SETTLEMENT'];
const fees={commissionMinor:100,warrantyMinor:400,warrantyDays:60};
function evidence(p,sku,codename,priceMinor){
  return {projectId:p.id,rootId:p.id,buildSha256:p.buildSha256,sellerTenantId:seller,versionId:p.versionId,rulesetId:p.rulesetId,
    verdictId:p.qualityId,approvalId:p.approvalId,verdict:'PASS',approved:true,platformNative:true,rightsVerified:true,
    historyComplete:true,lineageCount:1,fullProjectGrants:0,grantSequence:0,ownerEpoch:p.ownerEpoch,projectRevision:p.revision,
    score:p.qualityTotal,sku,scope:'Disposable synthetic terms, never an authorization for commerce',codename,currency:'CNY',priceMinor,...fees,
    ...(sku==='B'?{certificateRef:'test-only-certificate-bound-to-project-b'}:{})};
}
async function approveRelease(p,config,tag){
  const evidenceIds=[];
  for(const kind of kinds){
    const e=config.releaseEvidence[tag+'-'+kind];
    const {evidence}=await post('producer','release.recordEvidence',{projectId:p.id,versionId:p.versionId,
      buildSha256:p.buildSha256,kind,destination,reference:e.reference,digest:e.digest});
    evidenceIds.push(evidence.id);
  }
  let {release}=await post('author','release.propose',{projectId:p.id,versionId:p.versionId,buildSha256:p.buildSha256,scope:'MARKETPLACE',destination,evidenceIds});
  ({release}=await post('jury','release.approve',{releaseId:release.id,revision:release.revision,reason:'Synthetic independent fixture'}));
  ({release}=await post('owner','release.approve',{releaseId:release.id,revision:release.revision,reason:'Synthetic owner fixture'}));
  assert.equal(release.eligible,true);
}

try{
  await writeFile(identityFile,JSON.stringify({principals:Object.values(people).map(({token,...p})=>({...p,tokenHash:hash(token)}))}),{mode:0o600});
  await writeFile(keyFile,generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  await start();
  const a=await makeKnownBuild(),b=await makeSecondBuild();
  assert.notEqual(a.buildSha256,b.buildSha256);
  const until=Date.now()+20*60_000;
  const syntheticBytes=Buffer.from('Synthetic test-only grant marker. No source, people, licenses or funds.\n');
  const sourceSnapshotSha256=hash('nominal synthetic source snapshot B');
  const doc={kind:'FULL_PROJECT',filename:'synthetic-grant-marker.txt',sha256:hash(syntheticBytes),sourceSnapshotSha256};
  const config={marketEnabled:true,releaseEnabled:true,marketDestination:destination,provider:{id:'stub-provider-local',tenantId:'synthetic-institution',secretHex:randomBytes(32).toString('hex')},
    listing:{'publish-a':evidence(a,'A',one,12000),'publish-b':evidence(b,'B',two,18000)},
    artifacts:[{...binding(b),...doc}],releaseScopes:[a,b].map(p=>({...binding(p),scope:'MARKETPLACE',destination,approved:true})),
    releaseEvidence:Object.fromEntries([[a,'A'],[b,'B']].flatMap(([p,tag])=>kinds.map(kind=>{
      const reference=tag+'-'+kind;return [reference,{...binding(p),kind,destination,reference,digest:hash('synthetic '+reference),
        verified:true,issuerId:'local-synthetic-authority',observedAt:Date.now()-500,validUntil:until}];
    })))};
  await start(config);
  const {artifact}=await post('owner','delivery.register',{projectId:b.id,versionId:b.versionId,buildSha256:b.buildSha256,...doc,base64:syntheticBytes.toString('base64')});
  const {grant}=await post('owner','delivery.grant',{projectId:b.id,versionId:b.versionId,buildSha256:b.buildSha256,artifactId:artifact.id,
    recipientTenantId:seller,recipientUserId:'reader',purpose:'AUTHORIZED_BUILD'});
  config.listing['publish-b'].fullProjectGrants=1;config.listing['publish-b'].grantSequence=grant.auditSequence;
  await approveRelease(a,config,'A');await approveRelease(b,config,'B');
  await start(config);
  const {listing:la}=await post('owner','market.publish',{projectId:a.id,buildSha256:a.buildSha256,evidenceRef:'publish-a'});
  const {listing:lb}=await post('owner','market.publish',{projectId:b.id,buildSha256:b.buildSha256,evidenceRef:'publish-b'});
  config.storefrontEnabled=true;config.buyerPreviewEnabled=true;config.buyerPublicEnabled=true;
  config.storefrontListings=[[a,la],[b,lb]].map(([p,l])=>({...binding(p),listingId:l.id,approved:true,validUntil:until}));
  config.previewRights=[{listingId:la.id,tenantId:seller,ownerEpoch:a.ownerEpoch,buildSha256:a.buildSha256,licensed:true,
    licenseSha256:hash('local synthetic clip permission A only'),reference:'preview-a',validUntil:until}];
  config.buyers={[proof]:{approved:true,listingId:la.id,buyerTenantId:buyer,buildSha256:a.buildSha256,acceptsPriorFullProjectGrant:false}};
  await start(config);
  assert.equal((await post('owner','buyerpreview.publish_clip',{listingId:la.id,licenseRef:'preview-a'})).published,true);
  const {listings}=await fetch(origin+'/storefront/api/listings').then(x=>x.json());
  assert.equal(listings.length,2);assert.ok(listings.every(x=>!Object.hasOwn(x,'certificateRef')&&!Object.hasOwn(x,'scope')));
  const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const errors=[],outside=[],publicAuth=[];
  async function pageFor(width,height){
    const context=await browser.newContext({locale:'zh-CN',viewport:{width,height},hasTouch:width<500,isMobile:width<500,serviceWorkers:'block'});
    const page=await context.newPage();page.setDefaultTimeout(7500);page.on('pageerror',e=>errors.push(e.message));
    await context.route('**/*',route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==origin){outside.push(u.origin);return route.abort();}
      if(u.pathname.startsWith('/storefront/api/')||u.pathname==='/commercial/preview/clip')publicAuth.push(req.headers().authorization);
      return route.continue();
    });
    await page.goto(origin+'/storefront/');await page.locator('#listing-grid .listing-row').first().waitFor();
    return {page,context};
  }
  async function compare(page,{useFilter=false}={}){
    const choose=name=>page.getByRole('checkbox',{name:'对照 '+name,exact:true});
    await choose(one).check();assert.ok(await page.locator('#show-comparison').isDisabled());
    if(useFilter){
      await page.getByLabel('授权 SKU').selectOption('B');await page.getByRole('button',{name:'搜索',exact:true}).tap();
      await page.locator('#catalog-state').filter({hasText:'已显示 1 条挂牌'}).waitFor();
      assert.equal(await choose(one).count(),0);
      assert.ok((await page.locator('#compare-selection').innerText()).includes('已选一项'));
    }
    await choose(two).check();await page.getByRole('button',{name:'对照两项挂牌'}).click();
    await page.locator('#compare-state').filter({hasText:'已核对两项'}).waitFor();
    const rows=page.locator('#compare-grid article');
    for(const [name,sku,price,right] of [[one,'SKU A','120.00','授权历史等锁单时核验'],[two,'SKU B','180.00','存在过完整工程授权']]){
      const match=rows.filter({has:page.getByRole('heading',{name,exact:true})});
      assert.equal(await match.count(),1);
      const actual=await match.innerText();assert.ok(actual.includes(sku)&&actual.includes(price)&&actual.includes(right));
      assert.equal(actual.includes('test-only-certificate'),false);
    }
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  const desktop=await pageFor(1440,1040);
  await compare(desktop.page);await desktop.page.evaluate(()=>window.scrollTo(0,0));
  await screenshot(desktop.page,'marketplace-populated-comparison');
  await desktop.context.close();
  const mobile=await pageFor(390,844),page=mobile.page;
  await compare(page,{useFilter:true});
  const compareLink=name=>page.locator('#compare-grid').getByRole('link',{name:`查看 ${name} 详情`});
  await compareLink(two).tap();
  await page.getByRole('heading',{name:two,exact:true}).and(page.locator('#listing-title')).waitFor();
  await page.getByRole('button',{name:'播放公开预告'}).tap();
  await page.locator('#clip-state').filter({hasText:'没有可公开播放'}).waitFor();
  assert.equal(await page.locator('#buyer-proof').isVisible(),false);
  await page.getByRole('button',{name:'关闭挂牌详情'}).tap();
  await compareLink(one).tap();
  await page.getByRole('heading',{name:one,exact:true}).and(page.locator('#listing-title')).waitFor();
  const previewResponse=page.waitForResponse(res=>new URL(res.url()).pathname==='/commercial/preview/clip');
  await page.getByRole('button',{name:'播放公开预告'}).tap();
  const clip=await previewResponse;assert.ok(clip.ok());assert.equal(clip.headers()['content-type'],'image/apng');
  await page.locator('#clip-image').waitFor();
  assert.ok(await page.locator('#clip-image').evaluate(image=>image.naturalWidth>0));
  await screenshot(page,'marketplace-mobile-authorized-preview');
  await page.getByRole('button',{name:'查看锁单条件'}).tap();
  assert.ok(await page.locator('#checkout-title').evaluate(x=>x===document.activeElement));
  await page.getByRole('button',{name:'前往验证身份'}).tap();
  await page.getByLabel('租户访问令牌').fill(people.buyer.token);await page.getByRole('button',{name:'验证身份',exact:true}).tap();
  await page.locator('#lock-form').waitFor();assert.equal(await page.locator('#listing-title').textContent(),one);
  assert.ok(await page.locator('#lock-submit').isDisabled());
  await page.getByLabel('买方资格凭据编号').fill(proof);assert.ok(await page.locator('#lock-submit').isDisabled());
  await page.locator('#lock-accept').check();
  const confirmation=page.waitForResponse(resp=>resp.request().postDataJSON?.()?.action==='storefront.lock');
  await page.getByRole('button',{name:'确认锁单（不付款）'}).tap();
  const answer=await confirmation;assert.equal(answer.status(),200);
  const {purchase}=await answer.json();assert.equal(purchase.listingId,la.id);
  await page.locator('#order-detail-title').filter({hasText:one}).waitFor();
  assert.equal(await page.locator('#listing-comparison').isVisible(),false,'used listing must not leave a stale comparison visible');
  const order=await page.locator('#order-detail-facts').innerText();assert.ok(order.includes('尚未发起')&&order.includes('未换主'));
  assert.ok(!page.url().includes(proof)&&!page.url().includes(purchase.id));
  assert.equal((await fetch(origin+'/storefront/api/listings/'+la.id)).status,404);
  assert.equal((await fetch(origin+'/storefront/api/listings/'+lb.id)).status,200);
  assert.equal((await post('buyer','storefront.purchases')).purchases.length,1);
  await post('buyer','storefront.lock',{listingId:lb.id,revision:lb.revision,evidenceRef:proof},403);
  assert.ok(publicAuth.length>8&&publicAuth.every(v=>v===undefined));
  assert.deepEqual(outside,[]);assert.deepEqual(errors,[]);
  console.log(JSON.stringify({status:'POPULATED_MARKET_COMPARISON_LOCK_PASSED',listings:2,differentBuilds:true,sku:['A','B'],
    publicPreview:'licensed APNG',unlicensedPreview:'not served',lock:'authorized local fixture only',payment:false,ownershipMoved:false,browser:browser.version()}));
}finally{await browser?.close();await stop();await rm(dir,{recursive:true,force:true});}
