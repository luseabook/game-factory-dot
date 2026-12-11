import {createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {blueprintActions,simulateCampaign} from '../blueprint-engine/index.mjs';
import {canonical,digest,expectedReplay,hash,int,isHash,isObject,same,visibleState} from './plan.mjs';
import {validPng,ReceiptError} from './receipt.mjs';
import {CAMPAIGN_SCOPE,campaignAudioPlan,validateCampaignPlan} from './campaign.plan.mjs';
import {AUDIO_CASES,AUDIO_SCOPE,audioPath,inspectAudio} from './audio.mjs';

export {makeCampaignPlan} from './campaign.plan.mjs';
export async function captureCampaign(args){return (await import('./campaign.capture.mjs')).captureCampaign(args);}

const FORMAT='factory-autoqa-campaign-receipt-v1';
const DOMAIN=Buffer.from(FORMAT+'\0');
const keyId=key=>hash(key.export({type:'spki',format:'der'}));
const enc=m=>Buffer.concat([DOMAIN,Buffer.from(canonical(m))]);
const need=(yes,reason)=>{if(!yes)throw new ReceiptError(reason);};
const maxFile=512*1024,maxTotal=16*1024*1024;
const allowedAudio=new Set(AUDIO_CASES.map(audioPath));
const sum=items=>items.reduce((s,n)=>s+n,0);
const exact=(x,props)=>isObject(x)&&Object.keys(x).length===props.length&&props.every(k=>Object.hasOwn(x,k));
const skillFile=(i,scene)=>`level-${i+1}-skill-${scene}.png`;
const controlFile=(i,policy)=>`level-${i+1}-${policy.toLowerCase()}-end.png`;

export function sealCampaign({plan,observedAt,browser,observations=null,files={},failure=null,audio=null,audioFailure=null,signingKey}){
  const checked=validateCampaignPlan(plan), key=signingKey?.type==='private'?signingKey:createPrivateKey(signingKey);
  need(key.asymmetricKeyType==='ed25519','Expected an independent Ed25519 capture key');
  const packed=Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0);
  const m={format:FORMAT,scope:CAMPAIGN_SCOPE,runId:checked.runId,planSha256:digest(checked),binding:checked.binding,
    sourceDigest:checked.sourceDigest,observedAt,browser,observations,failure,audio,audioFailure,
    files:packed.map(([path,data])=>({path,bytes:data.byteLength,sha256:hash(data)}))};
  return {manifest:m,signature:{algorithm:'Ed25519',keyId:keyId(createPublicKey(key)),value:sign(null,enc(m),key).toString('base64url')},
    files:Object.fromEntries(packed.map(([path,data])=>[path,Buffer.from(data).toString('base64')]))};
}

function checkVisible(v){
  need(exact(v,['turn','turnLimit','target','progress','resource','lane','offer','completed','result'])&&
    int(v.turn,0,64)&&int(v.turnLimit,1,64)&&v.turn<=v.turnLimit&&int(v.target,1,10000)&&int(v.progress,0,10000)&&
    int(v.resource,0,10000)&&(v.lane===null||int(v.lane,0,100))&&typeof v.completed==='boolean','Malformed visible state');
  need(v.completed?v.offer===null&&exact(v.result,['won','score','turn'])&&typeof v.result.won==='boolean'&&
    int(v.result.score,0,1000000)&&v.result.turn===v.turn:v.result===null&&isObject(v.offer)&&canonical(v.offer).length<=2500,
  'Malformed campaign result/readout');
}
const sameResult=(a,b)=>exact(a,['won','score','turn'])&&same(a,b);
function inspectRun(run,policy,i,plan,frames,fail){
  const {id,seed}=plan.levels[i], bp=plan.campaign.levels[i].blueprint;
  need(exact(run,['id','seed','policy','initial','trace','terminal','idleElapsedMs','prefixWins'])&&
    run.id===id&&run.seed===seed&&run.policy===policy&&Array.isArray(run.trace)&&run.trace.length<=64&&
    Array.isArray(run.prefixWins)&&run.prefixWins.length===i,'Wrong campaign case or missing earned prefix');
  for(const [index,p] of run.prefixWins.entries()){
    const expected=expectedReplay(plan.campaign.levels[index].blueprint,{seed:plan.levels[index].seed,policy:'SKILL'}).terminal.result;
    need(exact(p,['id','result'])&&p.id===plan.levels[index].id,'Out-of-order earned prefix');
    if(!sameResult(p.result,expected)||p.result.won!==true)fail.add('CAMPAIGN_PREFIX_MISMATCH');
  }
  checkVisible(run.initial);checkVisible(run.terminal);
  const actions=blueprintActions[bp.family];
  let latest=0;
  for(const row of run.trace){
    need(exact(row,['action','atMs','visible'])&&actions.includes(row.action)&&int(row.atMs,latest,120000),'Malformed player touch trace');
    checkVisible(row.visible);latest=row.atMs;
  }
  need(policy==='IDLE'?run.trace.length===0&&int(run.idleElapsedMs,plan.idleWindowMs,10000):run.idleElapsedMs===null,
    'Idle comparator must observe an actual no-input time window');
  const expected=expectedReplay(bp,{seed,policy});
  const seen=run.trace.map(({action,visible})=>({action,visible}));
  if(!same(run.initial,expected.initial)||!same(seen,expected.trace)||!same(run.terminal,expected.terminal))fail.add('CAMPAIGN_REPLAY_MISMATCH');
  if(policy==='IDLE'&&!same(run.initial,run.terminal))fail.add('CAMPAIGN_IDLE_ADVANCES');
  const path=policy==='SKILL'?skillFile(i,'end'):controlFile(i,policy);
  need(frames.has(path),'Missing exact case end frame');
  if(policy==='SKILL')need(frames.has(skillFile(i,'start')),'Missing exact skill start frame');
  return {path,progress:run.terminal.progress-run.initial.progress,won:run.terminal.result?.won===true,
    firstRewardMs:run.trace.find(row=>row.visible.progress>run.initial.progress)?.atMs??null};
}

const positiveGrowth=(x,extra={})=>exact(x,['balance','unlocked','shield','boost','boostUnlocked'])&&int(x.balance,0,10000)&&
  typeof x.unlocked==='boolean'&&typeof x.boostUnlocked==='boolean'&&['locked','ready','armed','spent'].includes(x.shield)&&
  ['locked','ready','spent'].includes(x.boost)&&Object.entries(extra).every(([k,v])=>x[k]===v);
function inspectGrowth(plan,seen,skill,frames,fail){
  if(!isObject(seen)){fail.add('CAMPAIGN_GROWTH_MISSING');return null;}
  need(exact(seen,['earned','unlocked','reloaded','matched','boostEffect','secondRun']),'Malformed aged campaign observation');
  for(const key of ['earned','unlocked','reloaded'])need(positiveGrowth(seen[key]),`Missing ${key} growth readout`);
  for(const name of ['earned','unlocked','reloaded'])need(frames.has(`growth-${name}.png`),'Missing actual growth frame');
  const {earned,unlocked,reloaded,matched,boostEffect,secondRun}=seen;
  if(!positiveGrowth(earned,{balance:skill.length*2,unlocked:false,shield:'locked',boostUnlocked:false,boost:'locked'})||
    !positiveGrowth(unlocked,{balance:earned.balance-6,unlocked:true,boostUnlocked:true,shield:'locked',boost:'locked'})||
    !positiveGrowth(reloaded,{balance:unlocked.balance,unlocked:unlocked.unlocked,boostUnlocked:unlocked.boostUnlocked,
      shield:'ready',boost:'ready'}))fail.add('CAMPAIGN_GROWTH_NOT_PERSISTENT');
  let shieldEffect=null,boostBenefit=null;
  if(plan.growthPolicy==='PERSISTENCE_AND_MATCHED_SHIELD'){
    if(!isObject(matched)){fail.add('CAMPAIGN_SHIELD_EFFECT_MISSING');return {earned,unlocked,reloaded,shieldEffect,boostBenefit,
      secondRun:inspectSecondRun(plan,secondRun,null,frames,fail)};}
    need(exact(matched,['control','aged','armed','after','prefixActions'])&&
      exact(matched.control,['before','after'])&&exact(matched.aged,['before','after'])&&
      Array.isArray(matched.prefixActions)&&matched.prefixActions.length<=64&&
      matched.prefixActions.every(a=>blueprintActions['route-choice'].includes(a))&&
      positiveGrowth(matched.armed)&&positiveGrowth(matched.after)&&
      frames.has('growth-control.png')&&frames.has('growth-effect.png'),'Malformed matched campaign growth evidence');
    for(const path of ['control','aged'])for(const item of ['before','after'])checkVisible(matched[path][item]);
    const {control,aged,armed,after,prefixActions}=matched;
    const launch=expectedReplay(plan.campaign.levels[0].blueprint,{seed:plan.levels[0].seed,policy:'SKILL'});
    const firstBlocked=launch.trace.findIndex(r=>r.visible.offer?.blocked&&r.visible.resource>=2);
    const correctPrefix=firstBlocked<0?null:launch.trace.slice(0,firstBlocked+1).map(r=>r.action);
    const controlExpected=firstBlocked<0?null:launch.trace[firstBlocked].visible;
    shieldEffect=same(prefixActions,correctPrefix)&&same(control.before,controlExpected)&&same(control.before,aged.before)&&
      aged.before.offer?.blocked===true&&aged.before.resource>=2&&armed.shield==='armed'&&after.shield==='spent'&&
      control.after.turn===control.before.turn+1&&aged.after.turn===aged.before.turn+1&&
      control.after.progress===control.before.progress&&aged.after.progress===aged.before.progress+1;
    if(!shieldEffect)fail.add('CAMPAIGN_SHIELD_EFFECT_MISSING');
    if(boostEffect!==null){
      need(exact(boostEffect,['before','after','upgrade'])&&positiveGrowth(boostEffect.upgrade)&&
        frames.has('growth-boost.png'),'Malformed campaign capacitor comparison');
      checkVisible(boostEffect.before);checkVisible(boostEffect.after);
      const expectedAmount=Math.min(plan.campaign.levels[0].blueprint.rules.maxEnergy,boostEffect.before.resource+4);
      boostBenefit=same(boostEffect.before,aged.after)&&boostEffect.upgrade.boost==='spent'&&
        expectedAmount>boostEffect.before.resource&&same(boostEffect.after,{...boostEffect.before,resource:expectedAmount});
    }
    if(boostBenefit!==true)fail.add('CAMPAIGN_BOOST_EFFECT_MISSING');
  }else need(matched===null&&boostEffect===null,'Unrecognized growth comparator');
  return {earned,unlocked,reloaded,shieldEffect,boostBenefit,secondRun:inspectSecondRun(plan,secondRun,matched,frames,fail)};
}

function inspectSecondRun(plan,actual,matched,frames,fail){
  if(!isObject(actual)){fail.add('GROWTH_SECOND_RUN_NOT_COMPLETED');return null;}
  need(exact(actual,['levels','summary','endingWallet'])&&Array.isArray(actual.levels)&&
    actual.levels.length<=plan.levels.length&&int(actual.endingWallet,0,10000),'Malformed second campaign run');
  const replay=[];
  for(const [i,l] of plan.campaign.levels.entries()){
    replay.push(i?'advance':'start');if(i)replay.push('start');
    replay.push(...expectedReplay(l.blueprint,{seed:l.blueprint.seed,policy:'SKILL'}).trace.map(row=>row.action));
  }
  replay.push('buy-shield','buy-boost','replay');
  let verified=0,actualWallet=null;
  const levelEvidenceSha256=[];
  for(const [i,l] of actual.levels.entries()){
    const model=plan.campaign.levels[i];
    need(exact(l,['id','inputs','terminal'])&&l.id===model.id&&Array.isArray(l.inputs)&&l.inputs.length<=66&&
      l.inputs.every(x=>[...blueprintActions[model.blueprint.family],'use-shield','use-boost'].includes(x))&&
      frames.has(`aged-level-${i+1}-end.png`),'Malformed actual aged level or missing capture');
    checkVisible(l.terminal);
    if(i===0&&matched){
      const protectedPrefix=[...matched.prefixActions,'use-shield','direct','use-boost'];
      if(!same(l.inputs.slice(0,protectedPrefix.length),protectedPrefix))fail.add('GROWTH_EFFECT_NOT_CARRIED_TO_SECOND_RUN');
    }
    replay.push(i?'advance':'start');if(i)replay.push('start');replay.push(...l.inputs);
    try{
      const after=simulateCampaign(plan.campaign,{inputs:replay});
      if(same(l.terminal,visibleState(after.levelState))&&after.levelState.won===true)verified++;
      actualWallet=after.save.balance;
    }catch{/* Declared touches should replay exactly; below fails closed. */}
    levelEvidenceSha256.push(digest({level:model.id,l,frame:frames.get(`aged-level-${i+1}-end.png`)}));
  }
  if(verified!==plan.levels.length||!same(actual.summary,{status:'complete',run:2,wins:plan.levels.length})||
    actual.endingWallet!==actualWallet)fail.add('GROWTH_SECOND_RUN_NOT_COMPLETED');
  return {verifiedWins:verified,summary:actual.summary,endingWallet:actual.endingWallet,levelEvidenceSha256};
}

export function verifyCampaignReceipt(receipt,{plan,verificationKey,now=Date.now()}={}){
  const locked=validateCampaignPlan(plan);
  need(exact(receipt,['manifest','signature','files']),'Malformed campaign receipt');
  const {manifest:m,signature:s,files}=receipt;
  need(exact(m,['format','scope','runId','planSha256','binding','sourceDigest','observedAt','browser','observations','failure','files','audio','audioFailure'])&&
    m.format===FORMAT&&m.scope===CAMPAIGN_SCOPE&&m.runId===locked.runId&&m.planSha256===digest(locked)&&
    same(m.binding,locked.binding)&&m.sourceDigest===locked.sourceDigest&&
    int(m.observedAt,locked.createdAt,now+10000)&&now-locked.createdAt<=86400000,'Campaign receipt not pinned to plan, source, or build');
  need(exact(s,['algorithm','keyId','value'])&&s.algorithm==='Ed25519'&&isHash(s.keyId)&&
    typeof s.value==='string'&&/^[A-Za-z0-9_-]{86}$/.test(s.value),'Malformed campaign evidence signature');
  let key;
  try{key=verificationKey?.type==='public'?verificationKey:createPublicKey(verificationKey);}
  catch{throw new ReceiptError('Independently pinned campaign capture signer required');}
  const sig=Buffer.from(s.value,'base64url');
  need(key.asymmetricKeyType==='ed25519'&&keyId(key)===s.keyId&&sig.length===64&&sig.toString('base64url')===s.value&&
    verify(null,enc(m),key,sig),'Unverified campaign capture signature');
  const report={runId:locked.runId,scope:CAMPAIGN_SCOPE,adjudication:'INDEPENDENT_REVIEW_REQUIRED',binding:locked.binding,
    sourceDigest:locked.sourceDigest,evidenceSha256:digest(m),receiptSha256:digest({manifest:m,signature:s}),
    levelEvidenceSha256:[],failureCodes:[],metrics:null,audio:{status:'NOT_COLLECTED',scope:AUDIO_SCOPE,location:locked.audioLocation},audioHashes:[],
    notMeasured:['human_fun','long_term_retention','speaker_audio','physical_device','platform_or_legal_approval']};
  need(Array.isArray(m.files)&&m.files.length<=5*locked.levels.length+12&&isObject(files)&&
    Object.keys(files).length===m.files.length,'Campaign frame count differs');
  if(m.failure!==null){
    need(exact(m.failure,['code'])&&['BROWSER_UNAVAILABLE','CAMPAIGN_HOST_UNAVAILABLE'].includes(m.failure.code)&&
      m.browser===null&&m.observations===null&&m.audio===null&&m.audioFailure===null&&m.files.length===0,
    'Infrastructure failure cannot certify gameplay');
    return {...report,status:'RETRY_INFRA',failureCodes:[m.failure.code]};
  }
  need(exact(m.browser,['engine','version','viewport','touch','headless'])&&m.browser.engine==='Chromium'&&
    typeof m.browser.version==='string'&&/^\d+(?:\.\d+){1,4}$/.test(m.browser.version)&&m.browser.touch===true&&
    m.browser.headless===true&&same(m.browser.viewport,locked.viewport),'Expected real headless Chromium touch emulation');
  const frames=new Map(),pcmFiles=new Map();let total=0;
  const pathOk=/^(?:level-[1-6]-(?:skill-(?:start|end)|(?:idle|random)-end)|aged-level-[1-6]-end|growth-(?:earned|unlocked|reloaded|control|effect|boost)|diagnostic)\.png$/;
  for(const item of m.files){
    const isAudio=allowedAudio.has(item?.path);
    need(exact(item,['path','bytes','sha256'])&&typeof item.path==='string'&&(isAudio||pathOk.test(item.path))&&
      int(item.bytes,1,maxFile)&&isHash(item.sha256)&&Object.hasOwn(files,item.path)&&!frames.has(item.path)&&!pcmFiles.has(item.path),
    'Invalid campaign frame facts');
    total+=item.bytes;const payload=files[item.path];
    need(total<=maxTotal&&typeof payload==='string'&&payload.length===Math.ceil(item.bytes/3)*4&&
      /^[A-Za-z0-9+/]+={0,2}$/.test(payload),'Invalid campaign frame encoding or budget');
    const data=Buffer.from(payload,'base64');
    need(data.length===item.bytes&&data.toString('base64')===payload&&hash(data)===item.sha256&&
      (isAudio?data.length%2===0:validPng(data,locked.viewport)),'Campaign evidence bytes or format mismatch');
    if(isAudio){pcmFiles.set(item.path,data);report.audioHashes.push(item);}
    else frames.set(item.path,item);
  }
  const o=m.observations, failures=new Set();
  need(exact(o,['skill','idle','random','summary','growth','diagnostic','adTouches','externalRequests','pageErrors','overflowPx'])&&
    int(o.adTouches,0,10000)&&int(o.externalRequests,0,10000)&&int(o.overflowPx,0,10000)&&
    Array.isArray(o.pageErrors)&&o.pageErrors.length<=12&&o.pageErrors.every(e=>typeof e==='string'&&e.length>0&&e.length<=220)&&
    Object.values({skill:o.skill,idle:o.idle,random:o.random}).every(a=>Array.isArray(a)&&a.length<=locked.levels.length),
  'Invalid campaign observations');
  if(o.adTouches!==0||o.externalRequests!==0)failures.add('CAMPAIGN_OFFLINE_ZERO_ADS_NOT_OBSERVED');
  if(o.pageErrors.length)failures.add('CAMPAIGN_RUNTIME_ERROR');
  if(o.overflowPx>1)failures.add('CAMPAIGN_VIEWPORT_OVERFLOW');
  if(o.diagnostic!==null){
    need(typeof o.diagnostic==='string'&&/^[A-Z][A-Z0-9_]{0,49}$/.test(o.diagnostic),'Invalid campaign collector diagnostic');
    failures.add(o.diagnostic);
  }
  const checked={};
  for(const policy of ['skill','idle','random'])checked[policy]=o[policy].map((run,i)=>inspectRun(run,policy.toUpperCase(),i,locked,frames,failures));
  const {skill,idle,random}=checked,allLevelCases=[skill,idle,random].every(a=>a.length===locked.levels.length);
  report.levelEvidenceSha256=skill.map((row,i)=>digest({level:locked.levels[i],skill:o.skill[i],frame:frames.get(row.path),
    startFrame:frames.get(skillFile(i,'start')),idle:o.idle[i]??null,idleFrame:frames.get(controlFile(i,'IDLE'))??null,
    random:o.random[i]??null,randomFrame:frames.get(controlFile(i,'RANDOM'))??null}));
  if(!allLevelCases)failures.add('CAMPAIGN_CASES_INCOMPLETE');
  const skillWins=skill.filter(x=>x.won).length,idleWins=idle.filter(x=>x.won).length;
  const complete=skillWins===locked.levels.length;
  if(!complete||!exact(o.summary,['status','run','wins'])||!same(o.summary,{status:'complete',run:1,wins:locked.levels.length}))
    failures.add('CAMPAIGN_ZERO_AD_CLEAR_NOT_OBSERVED');
  const firstRewardMs=skill.map(x=>x.firstRewardMs);
  if(firstRewardMs.length!==locked.levels.length||firstRewardMs.some(t=>t===null||t>locked.firstRewardLimitMs))failures.add('CAMPAIGN_LATE_REWARD');
  let skillNetProgress=null,randomNetProgress=null,idleNetProgress=null,ratio=null;
  if(allLevelCases){
    idleNetProgress=idle.map(x=>x.progress);
    skillNetProgress=skill.map((x,i)=>x.progress-Math.max(0,idleNetProgress[i]));
    randomNetProgress=random.map((x,i)=>x.progress-Math.max(0,idleNetProgress[i]));
    ratio=sum(skillNetProgress)/Math.max(locked.levels.length,sum(randomNetProgress));
    if(ratio<locked.skillRatioMinimum)failures.add('CAMPAIGN_LOW_SKILL_DELTA');
    if(idleWins!==0)failures.add('CAMPAIGN_IDLE_WIN');
  }
  const growth=inspectGrowth(locked,o.growth,skill,frames,failures);
  need((m.audioFailure===null||m.audioFailure==='CAMPAIGN_AUDIO_CAPTURE_UNAVAILABLE')&&
    (m.audioFailure===null||m.audio===null)&&(!pcmFiles.size||m.audio!==null),'Malformed campaign audio evidence');
  let audio;
  try{audio=inspectAudio(campaignAudioPlan(locked),m.audio,pcmFiles);}
  catch(e){throw new ReceiptError('Campaign audio does not match signed plan and PNG/PCM evidence: '+e.message);}
  report.audio={...audio,location:locked.audioLocation,levelId:locked.levels[0].id};
  if(audio.status!=='PASS'){
    failures.add(m.audioFailure??(audio.status==='NOT_COLLECTED'?'CAMPAIGN_AUDIO_NOT_CAPTURED':'CAMPAIGN_AUDIO_GATE_FAILED'));
    for(const code of audio.failureCodes??[])failures.add(code);
  }
  const failureCodes=[...failures];
  return {...report,status:failureCodes.length?
    (m.audioFailure!==null&&failureCodes.length===1||audio.status==='RETRY_INFRA'&&failureCodes.length===(audio.failureCodes?.length??0)+1?
      'RETRY_INFRA':'REWORK_RECOMMENDED'):'PASS_FOR_REVIEW',failureCodes,
    metrics:{skillWins,idleWins:idle.length===locked.levels.length?idleWins:null,firstRewardMs,
      skillNetProgress,randomNetProgress,idleNetProgress,ratio,adTouches:o.adTouches,externalRequests:o.externalRequests,
      growth,summary:o.summary},frames:[...frames.values()]};
}
