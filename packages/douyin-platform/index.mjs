/** Platform boundary for native JavaScript Douyin Mini Games. No network or host credentials are embedded. */
const record=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const own=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key);
const key=(v,max=72)=>typeof v==='string'&&v.length<=max&&/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
const int=(v,lo,hi)=>Number.isSafeInteger(v)&&v>=lo&&v<=hi;
const clone=v=>JSON.parse(JSON.stringify(v));
const dayFormat=/^\d{4}-\d{2}-\d{2}$/;
const envelopeVersion=1;
const LIMIT=35_000,MAX_ATTEMPTS=64,MAX_EVENTS=80,MAX_GAME=12_000;
const eventsForbidden=/(email|phone|token|secret|openid|deviceid|address|password|url)/i;
const statuses=new Set(['PENDING','EARNED','CLAIMED','SKIPPED','UNAVAILABLE','UNKNOWN']);
const telemetryStatuses=new Set(['QUEUED','DISPATCHING','HANDED_TO_HOST','DISPATCH_UNKNOWN']);
export class DouyinPlatformError extends Error {
  constructor(code,message){super(message);this.name='DouyinPlatformError';this.code=code;}
}
const fail=(code,message)=>{throw new DouyinPlatformError(code,message);};
function canonicalData(v,depth=0){
  if(depth>20)fail('SAVE_INVALID','State nesting exceeds the local limit.');
  if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(Array.isArray(v))return v.map(item=>canonicalData(item,depth+1));
  if(record(v)&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null)){
    const names=Object.keys(v);
    if(names.some(k=>['__proto__','prototype','constructor'].includes(k)))fail('SAVE_INVALID','State contains a reserved key.');
    return Object.fromEntries(names.sort().map(k=>[k,canonicalData(v[k],depth+1)]));
  }
  fail('SAVE_INVALID','State must contain ordinary JSON values.');
}
function encodeValue(v){
  const normalized=canonicalData(v);
  if(JSON.stringify(normalized).length>MAX_GAME)fail('SAVE_INVALID','Game save exceeds the local state budget.');
  return normalized;
}
function checksum(text){
  let n=2166136261;
  for(let i=0;i<text.length;i++){n^=text.charCodeAt(i);n=Math.imul(n,16777619);}
  return (n>>>0).toString(16).padStart(8,'0');
}
const defaultDay=ms=>new Date(ms+8*3600*1000).toISOString().slice(0,10);
const validHostTime=ms=>int(ms,0,253402271999999);
const priorDays=(day,candidate)=>Math.round((Date.parse(day)-Date.parse(candidate))/86400000);
const validAttempt=r=>record(r)&&dayFormat.test(r.day)&&key(r.placement)&&key(r.attemptId)&&statuses.has(r.status);
const validTelemetry=r=>record(r)&&key(r.name)&&key(r.eventId)&&record(r.fields)&&telemetryStatuses.has(r.status);
const validEnvelope=s=>record(s)&&s.schema===envelopeVersion&&int(s.revision,0,Number.MAX_SAFE_INTEGER)&&record(s.game)&&
  int(s.game.version,1,65535)&&int(s.game.revision,0,Number.MAX_SAFE_INTEGER)&&own(s.game,'data')&&
  Array.isArray(s.attempts)&&s.attempts.length<=MAX_ATTEMPTS*7&&s.attempts.every(validAttempt)&&
  Array.isArray(s.events)&&s.events.length<=MAX_EVENTS&&s.events.every(validTelemetry);
function storage(tt,ns,initialVersion,initialEnabled){
  const enabled=initialEnabled&&typeof tt.getStorageSync==='function'&&typeof tt.setStorageSync==='function';
  const slots=[ns+'.gf.slot0',ns+'.gf.slot1'];
  let writing=false;
  const initial=()=>({schema:envelopeVersion,revision:0,game:{version:initialVersion,revision:0,data:null},attempts:[],events:[]});
  const read=()=>{
    if(!enabled)fail('STORAGE_UNAVAILABLE','Durable local storage is not configured.');
    let raw;
    try{raw=slots.map(name=>tt.getStorageSync(name));}catch{fail('STORAGE_UNAVAILABLE','Host storage could not be read.');}
    const choices=[];let nonempty=false;
    for(const v of raw){
      if(v===undefined||v===null||v==='')continue;
      nonempty=true;
      if(typeof v!=='string'||v.length>LIMIT)continue;
      try{
        const e=JSON.parse(v);
        if(typeof e.payload!=='string'||e.digest!==checksum(e.payload))continue;
        const data=JSON.parse(e.payload);
        if(validEnvelope(data))choices.push(data);
      }catch{}
    }
    choices.sort((a,b)=>b.revision-a.revision);
    if(!choices.length&&nonempty)fail('SAVE_CORRUPT','No local save copy could be verified; preserve the device data for recovery.');
    return choices[0]??initial();
  };
  const commit=(apply)=>{
    if(writing)fail('SAVE_REENTRANT','A local state update is already in progress.');
    writing=true;
    try{
      const next=read();
      if(next.revision>=Number.MAX_SAFE_INTEGER)fail('SAVE_LIMIT','Save revision exhausted.');
      const result=apply(next);
      if(result?.skip)return result.value;
      next.revision++;
      const payload=JSON.stringify(next);
      const envelope=JSON.stringify({payload,digest:checksum(payload)});
      if(envelope.length>LIMIT||!validEnvelope(next))fail('SAVE_LIMIT','Local state exceeds its bounded storage budget.');
      try{
        const selected=slots[next.revision%2];
        tt.setStorageSync(selected,envelope);
        if(tt.getStorageSync(selected)!==envelope)fail('SAVE_COMMIT_UNKNOWN','Host did not confirm the saved bytes.');
      }catch(e){
        if(e instanceof DouyinPlatformError)throw e;
        fail('SAVE_COMMIT_UNKNOWN','The local write could not be confirmed.');
      }
      return result?.value;
    }finally{writing=false;}
  };
  return {enabled,read,commit};
}
const unchanged=value=>({skip:true,value});
const mutation=value=>({value});
const idOf=r=>r.day+':'+r.attemptId;
const receiptView=r=>({status:r.status==='PENDING'?'UNKNOWN':r.status,...(['EARNED','CLAIMED'].includes(r.status)?{receiptId:idOf(r)}:{})});
function schema(events){
  const mapped=new Map();
  if(!record(events))return mapped;
  for(const [name,definition] of Object.entries(events)){
    if(!key(name,36)||eventsForbidden.test(name)||!record(definition)||Object.keys(definition).length>12)fail('TELEMETRY_CONFIG','Invalid telemetry schema.');
    const normalized=new Map();
    for(const [id,rule] of Object.entries(definition)){
      if(!key(id,36)||id==='event_id'||eventsForbidden.test(id))fail('TELEMETRY_CONFIG','Invalid telemetry field.');
      if(!['int','bool'].includes(rule)&&(!Array.isArray(rule)||!rule.length||rule.length>18||!rule.every(item=>key(item,32))))fail('TELEMETRY_CONFIG','Telemetry permits only integers, booleans and fixed enumerations.');
      normalized.set(id,Array.isArray(rule)?Object.freeze([...rule]):rule);
    }
    mapped.set(name,normalized);
  }
  return mapped;
}
export function createDouyinPlatform({
  tt,namespace,saveVersion=1,enableStorage=false,now=()=>Date.now(),dayKey=defaultDay,
  advertising={},telemetry={},setTimer=(cb,ms)=>setTimeout(cb,ms),clearTimer=token=>clearTimeout(token)
}={}){
  if(!tt||!key(namespace,60)||!int(saveVersion,1,65535)||typeof now!=='function'||typeof dayKey!=='function')fail('CONFIG_INVALID','A dedicated namespace, adapter and save version are required.');
  const store=storage(tt,namespace,saveVersion,enableStorage===true);
  const placements=new Map();
  if(advertising.enabled===true) {
    if(!key(advertising.adUnitId,128)||!record(advertising.placements))fail('ADS_CONFIG','Choose one authorized host ad unit and explicit placements.');
    for(const [name,opts] of Object.entries(advertising.placements)){
      if(!key(name,36)||!record(opts)||!int(opts.dailyLimit,1,8))fail('ADS_CONFIG','Invalid placement or daily limit.');
      placements.set(name,opts.dailyLimit);
    }
  }
  const timeoutMs=advertising.timeoutMs??120000;
  if(!int(timeoutMs,1000,180000))fail('ADS_CONFIG','Ad timeout is out of range.');
  const definitions=schema(telemetry.events);
  let disposed=false,ad=null,active=null,quarantined=false,waitingTerminal=null,visible=true,timer=null,startedAt=null,remaining=timeoutMs,flushing=false;
  let bindings=[];
  const time=()=>{const instant=now();if(!validHostTime(instant))fail('CLOCK_INVALID','Invalid host time.');return instant;};
  const day=()=>{const value=dayKey(time());if(typeof value!=='string'||!dayFormat.test(value)||!Number.isFinite(Date.parse(value)))fail('CLOCK_INVALID','Invalid business day.');return value;};
  const consent=()=>{
    if(telemetry.enabled!==true||!store.enabled||disposed||typeof telemetry.consent!=='function')return false;
    try{return telemetry.consent()===true;}catch{return false;}
  };
  const cap=()=>({storage:store.enabled,rewardedAds:store.enabled&&advertising.enabled===true&&placements.size>0&&typeof tt.createRewardedVideoAd==='function',telemetry:consent()&&typeof tt.reportAnalytics==='function'});
  const stop=()=>{if(timer!==null)clearTimer(timer);timer=null;startedAt=null;};
  const start=()=>{
    if(!active||!visible||disposed||timer!==null)return;
    startedAt=time();timer=setTimer(()=>{stop();settle('UNKNOWN',true);},remaining);
  };
  function settle(status,uncertain=false){
    if(!active)return;
    const attempt=active;active=null;stop();
    if(uncertain){quarantined=true;waitingTerminal=attempt;}
    else attempt.detach?.();
    try{
      const outcome=store.commit(state=>{
        const found=state.attempts.find(r=>r.day===attempt.day&&r.attemptId===attempt.attemptId);
        if(!found||found.status!=='PENDING')return unchanged({status:'UNKNOWN'});
        found.status=status;
        return mutation(receiptView(found));
      });
      attempt.done(outcome);
    }catch{attempt.done({status:'UNKNOWN'});}
  }
  function bind(obj,event,fn){
    const start=obj['on'+event], stop=obj['off'+event];
    if(typeof start!=='function')return false;
    start.call(obj,fn);
    if(typeof stop==='function')bindings.push(()=>stop.call(obj,fn));
    return true;
  }
  function provideAd(){
    if(ad)return ad;
    const hostAd=tt.createRewardedVideoAd({adUnitId:advertising.adUnitId});
    if(!hostAd||!['show','onClose','offClose','onError','offError'].every(method=>typeof hostAd[method]==='function'))
      fail('ADS_UNAVAILABLE','Host rewarded ad callbacks cannot be safely scoped to an attempt.');
    ad=hostAd;return ad;
  }
  function attachAttempt(hostAd,attempt){
    const terminal=status=>{
      if(disposed)return;
      if(waitingTerminal===attempt&&!active){
        waitingTerminal=null;quarantined=false;attempt.detach();
        return;
      }
      if(active===attempt)settle(status);
    };
    const onClose=data=>terminal(data?.isEnded===true?'EARNED':'SKIPPED');
    const onError=()=>terminal('UNAVAILABLE');
    attempt.detach=()=>{
      try{hostAd.offClose(onClose);}catch{}
      try{hostAd.offError(onError);}catch{}
    };
    try{
      hostAd.onClose(onClose);hostAd.onError(onError);
    }catch{
      attempt.detach();
      quarantined=true;
      fail('ADS_UNAVAILABLE','Host ad callbacks could not be safely attached.');
    }
  }
  if(advertising.enabled===true&&placements.size&&store.enabled){
    bind(tt,'Hide',()=>{
      visible=false;
      if(startedAt!==null)remaining=Math.max(0,remaining-Math.max(0,time()-startedAt));
      stop();
    });
    bind(tt,'Show',()=>{visible=true;start();});
  }
  const progressUpdate=(expectedRevision,existing,checkOnly=false)=>{
    if(!int(expectedRevision,0,Number.MAX_SAFE_INTEGER)||expectedRevision!==existing.revision)fail('SAVE_CONFLICT','Read the latest game save before mutation.');
    if(!checkOnly&&existing.revision>=Number.MAX_SAFE_INTEGER)fail('SAVE_LIMIT','Game revision exhausted.');
  };
  const save={
    read(){return clone(store.read().game);},
    write({expectedRevision,version,data}={}){
      const safe=encodeValue(data);
      return store.commit(envelope=>{
        const current=envelope.game;progressUpdate(expectedRevision,current);
        if(version!==current.version)fail('SAVE_VERSION_MISMATCH','Use an explicit migration to change the game schema.');
        envelope.game={version,revision:current.revision+1,data:safe};
        return mutation(clone(envelope.game));
      });
    },
    migrate({expectedRevision,toVersion,transform}={}){
      if(typeof transform!=='function'||!int(toVersion,1,65535))fail('SAVE_VERSION_MISMATCH','A synchronous forward transformation is required.');
      return store.commit(envelope=>{
        const current=envelope.game;progressUpdate(expectedRevision,current);
        if(toVersion<=current.version)fail('SAVE_VERSION_MISMATCH','Save versions must increase.');
        envelope.game={version:toVersion,revision:current.revision+1,data:encodeValue(transform(clone(current.data),current.version))};
        return mutation(clone(envelope.game));
      });
    }
  };
  const ads={
    watch({placement,attemptId,userInitiated=false}={}){
      if(userInitiated!==true||disposed||!visible||!cap().rewardedAds||!placements.has(placement)||!key(attemptId))return Promise.resolve({status:'UNAVAILABLE'});
      if(active)return Promise.resolve({status:'BUSY'});
      if(quarantined)return Promise.resolve({status:'HOST_UNCERTAIN'});
      let today, result;
      try {
        today=day();
        result=store.commit(state=>{
          const prior=state.attempts.find(r=>r.day===today&&r.attemptId===attemptId);
          if(prior){
            if(prior.placement!==placement)return unchanged({status:'CONFLICT'});
            return unchanged(receiptView(prior));
          }
          if(state.attempts.some(r=>r.day>today))return unchanged({status:'CLOCK_UNCERTAIN'});
          const todayRows=state.attempts.filter(r=>r.day===today);
          if(todayRows.length>=MAX_ATTEMPTS||todayRows.filter(r=>r.placement===placement&&['EARNED','CLAIMED'].includes(r.status)).length>=placements.get(placement))return unchanged({status:'LIMIT'});
          state.attempts=state.attempts.filter(r=>priorDays(today,r.day)<7);
          state.attempts.push({placement,attemptId,day:today,status:'PENDING'});
          return mutation(null);
        });
      }catch{return Promise.resolve({status:'STORAGE_UNAVAILABLE'});}
      if(result)return Promise.resolve(result);
      return new Promise(done=>{
        const expected={placement,attemptId,day:today,done};
        active=expected;remaining=timeoutMs;
        let current;
        try{current=provideAd();attachAttempt(current,expected);}catch{settle('UNAVAILABLE');return;}
        if(active!==expected)return;
        // Promise fulfillment does not prove an impression or a completed view.
        // A rejected/throwing show is treated as uncertain because a late host
        // callback cannot be distinguished from a later request on this singleton.
        try{
          start();
          if(active!==expected)return;
          const shown=current.show();
          if(shown&&typeof shown.then==='function')Promise.resolve(shown).catch(()=>{if(active===expected)settle('UNKNOWN',true);});
        }catch{if(active===expected)settle('UNKNOWN',true);}
      });
    },
    claim({receiptId,expectedRevision,apply}={}){
      if(disposed||typeof receiptId!=='string'||typeof apply!=='function')fail('REWARD_INVALID','A local receipt and synchronous pure save update are required.');
      return store.commit(state=>{
        const found=state.attempts.find(r=>idOf(r)===receiptId);
        if(!found)return unchanged({status:'NOT_FOUND'});
        if(found.status==='CLAIMED')return unchanged({status:'CLAIMED',receiptId,duplicate:true});
        if(found.status!=='EARNED')return unchanged({status:'UNAVAILABLE'});
        const game=state.game;progressUpdate(expectedRevision,game);
        const next=encodeValue(apply(clone(game.data),{receiptId,placement:found.placement}));
        state.game={version:game.version,revision:game.revision+1,data:next};
        found.status='CLAIMED';
        return mutation({status:'CLAIMED',receiptId,save:clone(state.game),duplicate:false});
      });
    },
    inspect(){
      return store.read().attempts.filter(row=>['EARNED','CLAIMED'].includes(row.status))
        .map(r=>({...receiptView(r),placement:r.placement}));
    }
  };
  const outbox={
    enqueue({name,eventId,fields={}}={}){
      if(!consent())return {status:'DISABLED'};
      const spec=definitions.get(name);
      if(!spec||!key(eventId)||!record(fields)||Object.keys(fields).some(k=>!spec.has(k)))fail('TELEMETRY_INPUT','Event is outside the configured telemetry schema.');
      const normalized={};
      for(const [id,rule] of spec){
        if(!own(fields,id))continue;
        const v=fields[id];
        if(rule==='int'&&!int(v,-1_000_000_000,1_000_000_000)||rule==='bool'&&typeof v!=='boolean'||Array.isArray(rule)&&!rule.includes(v))fail('TELEMETRY_INPUT','Telemetry field does not match its configured type.');
        normalized[id]=v;
      }
      return store.commit(state=>{
        const duplicate=state.events.find(x=>x.eventId===eventId);
        if(duplicate){
          if(duplicate.name!==name||JSON.stringify(duplicate.fields)!==JSON.stringify(normalized))fail('TELEMETRY_CONFLICT','An event ID already has immutable contents.');
          return unchanged({status:duplicate.status,eventId});
        }
        if(state.events.length>=MAX_EVENTS){
          const old=state.events.findIndex(r=>r.status==='HANDED_TO_HOST');
          if(old<0)return unchanged({status:'CAPACITY'});
          state.events.splice(old,1);
        }
        state.events.push({name,eventId,fields:normalized,status:'QUEUED'});
        return mutation({status:'QUEUED',eventId});
      });
    },
    flush({limit=10}={}){
      if(!consent()||typeof tt.reportAnalytics!=='function')return {status:'DISABLED',submitted:0,unknown:0};
      if(flushing)return {status:'BUSY',submitted:0,unknown:0};
      if(!int(limit,1,MAX_EVENTS))fail('TELEMETRY_INPUT','Invalid outbox limit.');
      let submitted=0,unknown=0;
      flushing=true;
      try{
        for(let i=0;i<limit&&consent();i++){
          const row=store.commit(state=>{
            const item=state.events.find(e=>e.status==='QUEUED');
            if(!item)return unchanged(null);
            item.status='DISPATCHING';return mutation(clone(item));
          });
          if(!row)break;
          let marked='HANDED_TO_HOST';
          try{tt.reportAnalytics(row.name,{...row.fields,event_id:row.eventId});}catch{marked='DISPATCH_UNKNOWN';}
          store.commit(state=>{
            const current=state.events.find(e=>e.eventId===row.eventId);
            if(current?.status!=='DISPATCHING')return unchanged(null);
            current.status=marked;return mutation(null);
          });
          if(marked==='HANDED_TO_HOST')submitted++;else unknown++;
        }
      }finally{flushing=false;}
      return {status:'ATTEMPTED',submitted,unknown};
    },
    inspect(){return store.read().events.map(e=>({name:e.name,eventId:e.eventId,status:e.status==='DISPATCHING'?'DISPATCH_UNKNOWN':e.status}));},
    erase(){return store.commit(state=>{state.events=[];return mutation({status:'CLEARED'});});}
  };
  function dispose(){
    if(disposed)return;
    if(active)settle('UNKNOWN',true);
    disposed=true;stop();
    waitingTerminal?.detach();waitingTerminal=null;
    for(const off of bindings)try{off();}catch{}
    bindings=[];
  }
  return Object.freeze({capabilities:cap,save:Object.freeze(save),ads:Object.freeze(ads),telemetry:Object.freeze(outbox),dispose});
}
