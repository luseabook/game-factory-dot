import {createServer} from 'node:http';
import {createPrivateKey,createPublicKey} from 'node:crypto';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {performance} from 'node:perf_hooks';
import {verifyArtifact} from '../blueprint-engine/index.mjs';
import {chooseAction,hash} from './plan.mjs';
import {campaignAudioPlan,campaignManifestMatches,validateCampaignPlan} from './campaign.plan.mjs';
import {sealCampaign} from './campaign.mjs';
import {audioReferenceResources,collectAudioCases,observed} from './browser.mjs';
import {deriveAudioFixture} from './audio.mjs';
import {createPulseCapture} from './pulse.mjs';

const require=createRequire(import.meta.url);
const types={'index.html':'text/html; charset=utf-8','game.js':'text/javascript; charset=utf-8',
  'style.css':'text/css; charset=utf-8','production-art.css':'text/css; charset=utf-8','LICENSES.json':'application/json'};
const contained=(obj,k)=>Object.prototype.hasOwnProperty.call(obj,k);
const snapshot=page=>page.screenshot({scale:'css',animations:'disabled',timeout:4000});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const integers=(raw)=>raw!==null&&/^(?:0|[1-9][0-9]*)$/.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):null;
const assertion=(yes,code)=>{if(!yes)throw Object.assign(new Error(code),{campaignCode:code});};

function unwrap(input){
  let v=input;
  if(typeof v==='string'){
    assertion(v.length<25*1024*1024,'CAMPAIGN_TRANSPORT_TOO_LARGE');v=JSON.parse(v);
  }
  if(v?.base64){
    assertion(typeof v.base64==='string'&&v.base64.length<25*1024*1024,'CAMPAIGN_TRANSPORT_TOO_LARGE');
    const raw=Buffer.from(v.base64,'base64');
    assertion(raw.toString('base64')===v.base64&&hash(raw)===v.sha256,'CAMPAIGN_BUILD_UNVERIFIED');v=JSON.parse(raw.toString('utf8'));
  }
  if(v?.promotion)return v;
  if(v?.files&&Object.values(v.files).every(b=>typeof b==='string'))v={...v,files:Object.fromEntries(Object.entries(v.files).map(([name,s])=>{
    const raw=Buffer.from(s,'base64');
    assertion(s.length<1024*1024&&raw.toString('base64')===s,'CAMPAIGN_BUILD_UNVERIFIED');return [name,raw];
  }))};
  return v;
}

async function boundArtifact(raw,plan,verificationKey){
  let artifact=unwrap(raw);
  if(artifact?.promotion){
    const {decodePromotedAssemblyArtifact}=await import('../commercial-assembly/index.mjs');
    artifact=decodePromotedAssemblyArtifact(artifact,{verificationKey,binding:plan.binding,sourceDigest:plan.sourceDigest});
  }else assertion(verifyArtifact(artifact,{verificationKey}),'CAMPAIGN_BUILD_UNVERIFIED');
  assertion(campaignManifestMatches(plan,artifact?.manifest),'CAMPAIGN_BUILD_UNVERIFIED');
  return artifact;
}

function buildResources(artifact){
  const table=new Map();
  for(const [name,bytes] of Object.entries(artifact.files)){
    const mediaType=types[name]??(/^media\/[a-f0-9]{64}\.png$/.test(name)?'image/png':null);
    assertion(mediaType,'CAMPAIGN_UNAPPROVED_BROWSER_RESOURCE');table.set('/'+name,[mediaType,bytes]);
  }
  return table;
}

async function currentLevel(page,index,locked){
  const level=page.getByTestId('campaign-level');
  assertion(await level.isVisible()&&await level.getAttribute('data-level-id')===locked.id&&
    integers(await level.getAttribute('data-number'))===index+1,'CAMPAIGN_LEVEL_ORDER_CHANGED');
}

async function shownSummary(page){
  const s=page.getByTestId('campaign-summary');
  if(!await s.isVisible())return null;
  return {status:await s.getAttribute('data-status'),run:integers(await s.getAttribute('data-run')),
    wins:integers(await s.getAttribute('data-wins'))};
}

async function shownGrowth(page){
  const c=page.getByTestId('campaign-currency'),s=page.getByTestId('campaign-growth');
  assertion(await c.isVisible()&&await s.isVisible(),'CAMPAIGN_GROWTH_MISSING');
  const unlocked=await s.getAttribute('data-unlocked'),boostUnlocked=await s.getAttribute('data-boost-unlocked');
  const balance=integers(await c.getAttribute('data-balance'));
  assertion(balance!==null&&['true','false'].includes(unlocked)&&['true','false'].includes(boostUnlocked),
    'CAMPAIGN_GROWTH_MISSING');
  return {balance,unlocked:unlocked==='true',shield:await s.getAttribute('data-shield'),
    boost:await s.getAttribute('data-boost'),boostUnlocked:boostUnlocked==='true'};
}

function noteOverflow(observations,value){observations.overflowPx=Math.min(10000,Math.max(observations.overflowPx,value));}

async function playLevel({page,plan,index,policy,prefixWins,observations,frames}){
  const locked=plan.levels[index], {blueprint}=plan.campaign.levels[index];
  await currentLevel(page,index,locked);
  const start=performance.now();
  await page.getByTestId('blueprint-start').tap();
  let lane=Math.floor((blueprint.rules.lanes??0)/2);
  const read=async n=>{
    const r=await observed(page,blueprint,lane,locked.seed,n);noteOverflow(observations,r.overflowPx);return r.visible;
  };
  const initial=await read(0),trace=[],strategy={};
  const path=`level-${index+1}-${policy.toLowerCase()}`;
  if(frames&&policy==='SKILL')frames[path+'-start.png']=await snapshot(page);
  let terminal=initial,idleElapsedMs=null;
  if(policy==='IDLE'){
    const t=performance.now();await sleep(plan.idleWindowMs+25);idleElapsedMs=Math.floor(performance.now()-t);
    terminal=await read(0);
  }else while(!terminal.completed&&trace.length<64){
    const action=chooseAction(blueprint,policy,locked.seed,terminal,strategy);
    await page.getByTestId('action-'+action).tap();
    if(blueprint.family==='dodge-collect')lane=Math.max(0,Math.min(blueprint.rules.lanes-1,lane+({left:-1,stay:0,right:1}[action])));
    terminal=await read(trace.length+1);
    trace.push({action,atMs:Math.floor(performance.now()-start),visible:terminal});
    assertion(performance.now()-start<110000,'CAMPAIGN_ACTION_TIMEOUT');
  }
  if(frames)frames[path+'-end.png']=await snapshot(page);
  return {id:locked.id,seed:locked.seed,policy,initial,trace,terminal,idleElapsedMs,prefixWins:[...prefixWins]};
}

async function earnPrefix(page,plan,index,observations){
  const prefixWins=[];
  for(let i=0;i<index;i++){
    const run=await playLevel({page,plan,index:i,policy:'SKILL',prefixWins,observations});
    assertion(run.terminal.result?.won===true,'CAMPAIGN_PREFIX_NOT_EARNED');
    prefixWins.push({id:run.id,result:run.terminal.result});
    await page.getByTestId('campaign-next').tap();
  }
  return prefixWins;
}

async function boostAndShield(args){
  const {page,plan,observations,frames,fresh}=args;
  const {blueprint}=plan.campaign.levels[0], {seed}=plan.levels[0];
  const growth={earned:await shownGrowth(page),unlocked:null,reloaded:null,matched:null,boostEffect:null,secondRun:null};
  frames['growth-earned.png']=await snapshot(page);
  await page.getByTestId('campaign-unlock').tap();
  await page.getByTestId('campaign-unlock-boost').tap();
  growth.unlocked=await shownGrowth(page);
  frames['growth-unlocked.png']=await snapshot(page);
  await page.getByTestId('campaign-replay').tap();await currentLevel(page,0,plan.levels[0]);
  await page.reload({waitUntil:'domcontentloaded',timeout:6500});
  await currentLevel(page,0,plan.levels[0]);
  growth.reloaded=await shownGrowth(page);
  frames['growth-reloaded.png']=await snapshot(page);
  const finish=async ({started=null,launchInputs=[]}={})=>{
    const levels=[],prefixWins=[];
    let first=started;
    if(started!==null){
      const strategy={};
      let inGameCount=launchInputs.filter(a=>!a.startsWith('use-')).length;
      while(!first.completed&&inGameCount<64){
        const action=chooseAction(blueprint,'SKILL',seed,first,strategy);
        await page.getByTestId('action-'+action).tap();launchInputs.push(action);
        first=await read(page,++inGameCount);
      }
    }
    for(let i=0;i<plan.levels.length;i++){
      if(i)await page.getByTestId('campaign-next').tap();
      let terminal=first,inputs=launchInputs;
      if(!i&&first===null||i){
        const run=await playLevel({page,plan,index:i,policy:'SKILL',prefixWins,observations});
        terminal=run.terminal;inputs=run.trace.map(row=>row.action);
      }
      frames[`aged-level-${i+1}-end.png`]=await snapshot(page);
      levels.push({id:plan.levels[i].id,inputs,terminal});
      if(terminal.result?.won!==true)break;
      prefixWins.push({id:plan.levels[i].id,result:terminal.result});
    }
    return {levels,summary:await shownSummary(page),endingWallet:(await shownGrowth(page)).balance};
  };
  if(plan.growthPolicy!=='PERSISTENCE_AND_MATCHED_SHIELD'){
    growth.secondRun=await finish();return growth;
  }

  // Earliest affordable visibly blocked decision encountered by the locked Skill policy.
  // Both players touch the same blocked direct action; the only change is earned equipment.
  const skill=observations.skill[0];
  const first=skill.trace.findIndex(x=>x.visible.offer?.blocked&&x.visible.resource>=2);
  if(first<0){growth.secondRun=await finish();return growth;}
  const prefixActions=skill.trace.slice(0,first+1).map(x=>x.action);
  const read=async (p,n)=>{
    const r=await observed(p,blueprint,0,seed,n);noteOverflow(observations,r.overflowPx);return r.visible;
  };
  const prepare=async p=>{
    await p.getByTestId('blueprint-start').tap();
    for(const action of prefixActions)await p.getByTestId('action-'+action).tap();
    return read(p,prefixActions.length);
  };
  const control=await fresh(async p=>{
    const before=await prepare(p);await p.getByTestId('action-direct').tap();
    const after=await read(p,prefixActions.length+1);frames['growth-control.png']=await snapshot(p);
    return {before,after};
  });
  const agedBefore=await prepare(page);
  await page.getByTestId('campaign-use-shield').tap();const armed=await shownGrowth(page);
  await page.getByTestId('action-direct').tap();
  const agedAfter=await read(page,prefixActions.length+1),after=await shownGrowth(page);
  frames['growth-effect.png']=await snapshot(page);
  growth.matched={control,aged:{before:agedBefore,after:agedAfter},armed,after,prefixActions};
  let terminal=agedAfter;
  const launchInputs=[...prefixActions,'use-shield','direct'];
  if(await page.getByTestId('campaign-use-boost').isVisible()){
    await page.getByTestId('campaign-use-boost').tap();
    const boosted=await read(page,prefixActions.length+1),upgrade=await shownGrowth(page);
    growth.boostEffect={before:agedAfter,after:boosted,upgrade};frames['growth-boost.png']=await snapshot(page);
    terminal=boosted;launchInputs.push('use-boost');
  }
  growth.secondRun=await finish({started:terminal,launchInputs});
  return growth;
}

export async function captureCampaign({plan,artifact,artifactVerificationKey,captureSigningKey,
  executablePath=process.env.FACTORY_BROWSER_EXECUTABLE,now=()=>Date.now(),onDiagnostic}={}){
  const locked=validateCampaignPlan(plan), build=await boundArtifact(artifact,locked,artifactVerificationKey);
  const signer=captureSigningKey?.type==='private'?captureSigningKey:createPrivateKey(captureSigningKey);
  assertion(signer.asymmetricKeyType==='ed25519'&&
    hash(createPublicKey(signer).export({type:'spki',format:'der'}))!==build.signature.keyId,'CAMPAIGN_REQUIRES_INDEPENDENT_SIGNER');
  const infra=code=>sealCampaign({plan:locked,browser:null,observedAt:now(),failure:{code},signingKey:signer});
  const paths=buildResources(build),frames={},audioPlan=campaignAudioPlan(locked),fixture=deriveAudioFixture(audioPlan);
  let browser,pulse,audioFailure=null;
  if(fixture)try{pulse=await createPulseCapture();}
  catch(e){onDiagnostic?.(e);audioFailure='CAMPAIGN_AUDIO_CAPTURE_UNAVAILABLE';}
  try{
    const {chromium}=require('playwright');
    browser=await chromium.launch({headless:true,timeout:8000,...(pulse?{ignoreDefaultArgs:['--mute-audio'],env:pulse.env}:{}),
      ...(executablePath?{executablePath}:{})});
  }catch(e){onDiagnostic?.(e);await pulse?.close();return infra('BROWSER_UNAVAILABLE');}
  const reference=audioReferenceResources();
  const observations={skill:[],idle:[],random:[],summary:null,growth:null,diagnostic:null,adTouches:0,
    pageErrors:[],overflowPx:0,externalRequests:0};
  const host=createServer((req,res)=>{
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    const asset=paths.get(path)??(pulse?reference.get(path):null);
    if(req.method!=='GET'||!asset)return res.writeHead(404).end();
    const [mediaType,bytes]=asset;
    return res.writeHead(200,{'Content-Type':mediaType,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"}).end(bytes);
  });
  try{
    try{host.listen(0,'127.0.0.1');await once(host,'listening');}
    catch(e){onDiagnostic?.(e);return infra('CAMPAIGN_HOST_UNAVAILABLE');}
    const origin='http://127.0.0.1:'+host.address().port;
    const fresh=async perform=>{
      const context=await browser.newContext({viewport:locked.viewport,hasTouch:true,isMobile:true,deviceScaleFactor:1,serviceWorkers:'block'});
      let page;
      try{
        page=await context.newPage();page.setDefaultTimeout(3800);
        page.on('pageerror',e=>{if(observations.pageErrors.length<12)observations.pageErrors.push(String(e?.message||'Page error').slice(0,220));});
        await page.route('**/*',route=>{
          const u=new URL(route.request().url());
          if(u.origin===origin&&paths.has(u.pathname)&&route.request().method()==='GET')return route.continue();
          if(!(u.origin===origin&&u.pathname==='/favicon.ico'))observations.externalRequests=Math.min(10000,observations.externalRequests+1);
          return route.abort();
        });
        const nav=await page.goto(origin+'/index.html',{waitUntil:'domcontentloaded',timeout:7000});
        assertion(nav?.ok(),'CAMPAIGN_PAGE_DID_NOT_LOAD');
        return await perform(page);
      }catch(e){
        if(page)try{frames['diagnostic.png']??=await snapshot(page);}catch{/* no substitute screenshot */}
        throw e;
      }finally{await context.close();}
    };
    try{
      await fresh(async page=>{
        const prefixWins=[];
        for(let i=0;i<locked.levels.length;i++){
          if(i)await page.getByTestId('campaign-next').tap();
          const run=await playLevel({page,plan:locked,index:i,policy:'SKILL',prefixWins,observations,frames});
          observations.skill.push(run);
          if(run.terminal.result?.won!==true)break;
          prefixWins.push({id:run.id,result:run.terminal.result});
        }
        observations.summary=await shownSummary(page);
        if(observations.summary?.status==='complete')observations.growth=await boostAndShield({page,plan:locked,observations,frames,fresh});
      });
      for(const policy of ['IDLE','RANDOM'])for(let i=0;i<locked.levels.length;i++){
        await fresh(async page=>{
          const prefixWins=await earnPrefix(page,locked,i,observations);
          const run=await playLevel({page,plan:locked,index:i,policy,prefixWins,observations,frames});
          observations[policy.toLowerCase()].push(run);
        });
      }
    }catch(e){onDiagnostic?.(e);observations.diagnostic=e.campaignCode??'CAMPAIGN_CAPTURE_DID_NOT_COMPLETE';}
    let audio=null,audioFiles={};
    if(!audioFailure)try{
      ({audio,audioFiles}=await collectAudioCases({browser,artifactOrigin:origin,plan:audioPlan,pulse,fixture,
        acceptResource:path=>paths.has(path)||reference.has(path),defaultSeedUrl:true}));
    }catch(e){onDiagnostic?.(e);audioFailure='CAMPAIGN_AUDIO_CAPTURE_UNAVAILABLE';}
    return sealCampaign({plan:locked,browser:{engine:'Chromium',version:browser.version(),viewport:locked.viewport,touch:true,headless:true},
      observations,observedAt:now(),files:{...frames,...audioFiles},audio,audioFailure,signingKey:signer});
  }finally{
    try{await browser.close();}finally{
      try{if(host.listening)await new Promise(resolve=>host.close(resolve));}finally{await pulse?.close();}
    }
  }
}
