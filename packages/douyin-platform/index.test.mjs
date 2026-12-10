import test from 'node:test';
import assert from 'node:assert/strict';
import {createDouyinPlatform} from './index.mjs';

function fixture(){
  const storage=new Map(),events=[],listeners={Close:new Set(),Error:new Set(),Hide:new Set(),Show:new Set()};
  let instant=Date.parse('2026-12-10T12:00:00Z'),sessionReject=false,throwTelemetry=false,writeFailure=false;
  const timers=new Map();
  let serial=0,shows=0,created=0;
  const hostAd={
    show(){shows++;return sessionReject?Promise.reject(new Error('fixture only')):Promise.resolve();},
    onClose(cb){listeners.Close.add(cb);},offClose(cb){listeners.Close.delete(cb);},
    onError(cb){listeners.Error.add(cb);},offError(cb){listeners.Error.delete(cb);}
  };
  const tt={
    getStorageSync:(k)=>storage.get(k)||'',
    setStorageSync:(k,value)=>{if(writeFailure)throw Error('fixture storage failure');storage.set(k,value);},
    createRewardedVideoAd(args){assert.equal(args.adUnitId,'fixture-ad-slot');created++;return hostAd;},
    onHide(cb){listeners.Hide.add(cb);},offHide(cb){listeners.Hide.delete(cb);},
    onShow(cb){listeners.Show.add(cb);},offShow(cb){listeners.Show.delete(cb);},
    reportAnalytics(name,fields){events.push({name,fields});if(throwTelemetry)throw Error('fixture host exception');}
  };
  const args={tt,namespace:'switchlane-test',enableStorage:true,now:()=>instant,advertising:{
    enabled:true,adUnitId:'fixture-ad-slot',placements:{continue:{dailyLimit:1},double:{dailyLimit:2}},timeoutMs:5000
  },setTimer:(cb,delay)=>{const handle=++serial;timers.set(handle,{cb,delay});return handle;},clearTimer:id=>timers.delete(id)};
  const fire=(event,data)=>{for(const cb of [...listeners[event]])cb(data);};
  const expire=()=>{const [entry]=timers.values();assert.ok(entry);entry.cb();};
  const opt={placement:'continue',attemptId:'fixture-attempt-1',userInitiated:true};
  return {tt,storage,events,listeners,timers,args,opt,fire,expire,stats:()=>({shows,created}),
    move:n=>instant+=n,reject:v=>sessionReject=v,throwTelemetry:v=>throwTelemetry=v,writeFailure:v=>writeFailure=v};
}

test('storage, ads and reporting are off unless explicitly configured',async()=>{
  const f=fixture();
  const api=createDouyinPlatform({tt:f.tt,namespace:'default-off'});
  assert.deepEqual(api.capabilities(),{storage:false,rewardedAds:false,telemetry:false});
  assert.equal((await api.ads.watch(f.opt)).status,'UNAVAILABLE');
  assert.equal(api.telemetry.enqueue({name:'round',eventId:'a'}).status,'DISABLED');
  assert.throws(()=>api.save.read(),{code:'STORAGE_UNAVAILABLE'});
  assert.equal(f.stats().created,0);
});
test('versioned save restarts, conflicts, explicitly migrates, and preserves previous valid copy',()=>{
  const f=fixture(),api=createDouyinPlatform(f.args);
  assert.deepEqual(api.save.read(),{version:1,revision:0,data:null});
  assert.deepEqual(api.save.write({expectedRevision:0,version:1,data:{score:7}}),{version:1,revision:1,data:{score:7}});
  assert.throws(()=>api.save.write({expectedRevision:0,version:1,data:{score:9}}),{code:'SAVE_CONFLICT'});
  assert.throws(()=>api.save.write({expectedRevision:1,version:2,data:{score:9}}),{code:'SAVE_VERSION_MISMATCH'});
  assert.deepEqual(api.save.migrate({expectedRevision:1,toVersion:2,transform:(value,from)=>({points:value.score,oldVersion:from})}),
    {version:2,revision:2,data:{oldVersion:1,points:7}});
  const second=createDouyinPlatform(f.args);
  assert.equal(second.save.read().version,2);
  f.storage.set('switchlane-test.gf.slot0','bad slot');
  assert.equal(second.save.read().revision,1);
  f.storage.set('switchlane-test.gf.slot1','bad slot');
  assert.throws(()=>second.save.read(),{code:'SAVE_CORRUPT'});
  api.dispose();second.dispose();
});
test('display promise is not completion; close + durable claim grants only once',async()=>{
  const f=fixture(),api=createDouyinPlatform(f.args);
  assert.equal((await api.ads.watch({...f.opt,userInitiated:false})).status,'UNAVAILABLE');
  const pending=api.ads.watch(f.opt);
  const [oldClose]=f.listeners.Close;
  await Promise.resolve();
  assert.deepEqual(api.ads.inspect(),[]);
  assert.equal((await api.ads.watch({...f.opt,attemptId:'fixture-attempt-2'})).status,'BUSY');
  f.fire('Close',{isEnded:true,count:99});
  const receipt=await pending;
  assert.equal(receipt.status,'EARNED');
  const first=api.ads.claim({receiptId:receipt.receiptId,expectedRevision:0,apply:(save,context)=>({points:(save?.points??0)+1,placement:context.placement})});
  assert.deepEqual(first.save.data,{placement:'continue',points:1});
  assert.equal(api.ads.claim({receiptId:receipt.receiptId,expectedRevision:0,apply:()=>assert.fail('duplicate update')}).duplicate,true);
  assert.equal((await api.ads.watch({...f.opt,attemptId:'fixture-attempt-2'})).status,'LIMIT');
  const next=api.ads.watch({placement:'double',attemptId:'fixture-attempt-3',userInitiated:true});
  oldClose({isEnded:true});
  assert.deepEqual(api.ads.inspect().map(r=>r.status),['CLAIMED']);
  f.fire('Close',{isEnded:false});
  assert.equal((await next).status,'SKIPPED');
  assert.deepEqual(f.stats(),{created:1,shows:2});
  api.dispose();
});
test('host rejection and timeout quarantine stale terminal events; lifecycle pauses timeout',async()=>{
  const f=fixture(),api=createDouyinPlatform(f.args);
  f.reject(true);
  assert.equal((await api.ads.watch(f.opt)).status,'UNKNOWN');
  assert.equal((await api.ads.watch({...f.opt,attemptId:'queued-during-unknown'})).status,'HOST_UNCERTAIN');
  f.fire('Close',{isEnded:true});
  assert.deepEqual(api.ads.inspect(),[]);
  f.reject(false);
  const next=api.ads.watch({...f.opt,attemptId:'second-window'});
  f.move(700); f.fire('Hide');assert.equal(f.timers.size,0);
  f.move(80000);f.fire('Show');assert.equal([...f.timers.values()][0].delay,4300);
  f.expire();assert.equal((await next).status,'UNKNOWN');
  f.fire('Error',{errCode:1004});
  assert.deepEqual(api.ads.inspect(),[]);
  const last=api.ads.watch({...f.opt,attemptId:'third-window'});
  f.fire('Error',{errCode:1004});
  assert.equal((await last).status,'UNAVAILABLE');
  api.dispose();assert.equal(f.listeners.Hide.size,0);assert.equal(f.listeners.Close.size,0);
});
test('storage failure stops reward claims instead of changing game progress',async()=>{
  const f=fixture(),api=createDouyinPlatform(f.args);
  const ad=api.ads.watch(f.opt);f.fire('Close',{isEnded:true});
  const {receiptId}=await ad;
  f.writeFailure(true);
  assert.throws(()=>api.ads.claim({receiptId,expectedRevision:0,apply:()=>({coins:1})}),{code:'SAVE_COMMIT_UNKNOWN'});
  assert.equal(api.save.read().revision,0);
  f.writeFailure(false);
  assert.equal(api.ads.claim({receiptId,expectedRevision:0,apply:()=>({coins:1})}).status,'CLAIMED');
  assert.equal(api.save.read().data.coins,1);
  api.dispose();
});
test('telemetry only emits opt-in typed values, dedupes IDs and leaves host send ambiguity',()=>{
  const f=fixture();let consent=false;
  const api=createDouyinPlatform({...f.args,telemetry:{enabled:true,consent:()=>consent,events:{round_done:{route:['direct','bank'],won:'bool',score:'int'}}}});
  const item={name:'round_done',eventId:'round-1',fields:{route:'direct',won:true,score:7}};
  assert.equal(api.telemetry.enqueue(item).status,'DISABLED');
  consent=true;
  assert.equal(api.telemetry.enqueue(item).status,'QUEUED');
  assert.equal(api.telemetry.enqueue(item).status,'QUEUED');
  assert.throws(()=>api.telemetry.enqueue({...item,fields:{...item.fields,email:'not allowed'}}),{code:'TELEMETRY_INPUT'});
  assert.throws(()=>api.telemetry.enqueue({...item,fields:{...item.fields,score:99}}),{code:'TELEMETRY_CONFLICT'});
  assert.deepEqual(api.telemetry.flush(),{status:'ATTEMPTED',submitted:1,unknown:0});
  assert.deepEqual(f.events,[{name:'round_done',fields:{route:'direct',won:true,score:7,event_id:'round-1'}}]);
  api.telemetry.enqueue({...item,eventId:'round-2'});
  f.throwTelemetry(true);
  assert.deepEqual(api.telemetry.flush(),{status:'ATTEMPTED',submitted:0,unknown:1});
  f.throwTelemetry(false);
  assert.equal(api.telemetry.flush().submitted,0);
  assert.equal(api.telemetry.inspect()[1].status,'DISPATCH_UNKNOWN');
  api.telemetry.erase();assert.deepEqual(api.telemetry.inspect(),[]);
  api.dispose();
});
