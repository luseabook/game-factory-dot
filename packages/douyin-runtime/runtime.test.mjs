import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildDouyin } from './build.mjs';
import { createDouyinGame } from './runtime.mjs';
import { simulate, DEFAULT_SEED } from '../graybox/engine.mjs';

function nativeMock() {
  const events=new Map(), frames=new Map();
  let clock=0,id=0,canvasCount=0;
  const labels=[], transforms=[];
  const noop=()=>{};
  const ctx={ fillRect:noop,strokeRect:noop,beginPath:noop,moveTo:noop,lineTo:noop,arc:noop,stroke:noop,fill:noop,
    setTransform(...args){transforms.push(args);},fillText(label){labels.push(label);} };
  const canvas={width:360,height:640,getContext(kind){assert.equal(kind,'2d');return ctx;}};
  let viewport={screenWidth:360,screenHeight:640,pixelRatio:2,safeArea:{left:0,right:360,top:24,bottom:616}};
  const tt={
    createCanvas(){canvasCount++;return canvas;},
    getSystemInfoSync(){return viewport;},
  };
  for(const name of ['TouchStart','TouchEnd','TouchMove','TouchCancel','Hide','Show']) {
    tt['on'+name]=cb=>events.set(name,cb);
    tt['off'+name]=cb=>{if(events.get(name)===cb) events.delete(name);};
  }
  const raf=fn=>{frames.set(++id,fn);return id;};
  const cancelRaf=ref=>frames.delete(ref);
  const emit=(event,data)=>events.get(event)?.(data);
  const points={scenarioA:[90,168],scenarioB:[265,168],start:[180,482],direct:[90,482],bank:[265,482]};
  function press(key, identifier=7) {
    const [screenX,screenY]=points[key];
    const p={identifier,screenX,screenY};
    emit('TouchStart',{touches:[p],changedTouches:[p]});
    emit('TouchEnd',{touches:[],changedTouches:[p]});
  }
  function advance(millis) {
    for (let i=0;i<millis;i+=16) {
      clock+=16;
      const scheduled=[...frames.values()]; frames.clear(); scheduled.forEach(fn=>fn(clock));
    }
  }
  return {tt,raf,cancelRaf,emit,press,advance,labels,transforms,canvas,
    setViewport(info){viewport=info;}, get count(){return canvasCount;},
    get pending(){return frames.size;}, get clock(){return clock;}};
}

test('native Canvas gestures replay the actual shared H5 rules for each scenario and action', () => {
  const mock=nativeMock();
  const seed=93;
  const runtime=createDouyinGame(mock.tt,{raf:mock.raf,cancelRaf:mock.cancelRaf,seed});
  assert.equal(mock.count,1);
  assert.equal(mock.canvas.width,720);
  assert.equal(mock.canvas.height,1280);
  assert.deepEqual(mock.transforms[0],[2,0,0,2,0,0]);
  for (const scenario of ['A','B']) for (const action of ['direct','bank']) {
    mock.press('scenario'+scenario); mock.press('start'); mock.press(action);
    assert.equal(runtime.snapshot().phase,'travel');
    mock.advance(2000);
    assert.equal(runtime.snapshot().phase,'result');
    assert.deepEqual(runtime.snapshot().outcome,simulate({scenario,seed,action}));
    assert.ok(mock.labels.includes(`得分 ${simulate({scenario,seed,action}).score} · 已过 ${scenario==='A'?1:action==='bank'?2:1}/2`));
  }
  runtime.dispose();
  assert.equal(mock.pending,0);
});

test('hide pauses frames, show resumes them, and stale touch does not activate a button', () => {
  const mock=nativeMock();
  const runtime=createDouyinGame(mock.tt,{raf:mock.raf,cancelRaf:mock.cancelRaf});
  const p={identifier:1,screenX:180,screenY:482};
  mock.emit('TouchStart',{touches:[p],changedTouches:[p]});
  mock.emit('Hide');
  mock.emit('Show');
  mock.emit('TouchEnd',{touches:[],changedTouches:[p]});
  assert.equal(runtime.snapshot().phase,'ready');
  mock.press('start'); mock.press('direct');
  mock.advance(160);
  mock.emit('Hide'); assert.equal(mock.pending,0);
  mock.advance(2500);
  assert.equal(runtime.snapshot().phase,'travel');
  assert.equal(runtime.snapshot().visible,false);
  mock.emit('Show'); assert.equal(mock.pending,1);
  mock.advance(100);
  assert.equal(runtime.snapshot().phase,'travel');
  mock.advance(1800);
  assert.equal(runtime.snapshot().phase,'result');
  assert.equal(runtime.snapshot().outcome.won,true);
});

test('cancelled, wrong-finger and multi-touch gestures do not start a route', () => {
  const mock=nativeMock();
  const runtime=createDouyinGame(mock.tt,{raf:mock.raf,cancelRaf:mock.cancelRaf});
  const a={identifier:1,screenX:180,screenY:482}, b={...a,identifier:2};
  const tap=(first,end)=>{mock.emit('TouchStart',{touches:first,changedTouches:first});mock.emit('TouchEnd',{touches:[],changedTouches:[end]});};
  tap([a,b],a); assert.equal(runtime.snapshot().phase,'ready');
  tap([a],b); assert.equal(runtime.snapshot().phase,'ready');
  mock.emit('TouchCancel');
  mock.press('start'); assert.equal(runtime.snapshot().phase,'select');
  const down={identifier:3,screenX:90,screenY:482};
  mock.emit('TouchStart',{touches:[down],changedTouches:[down]});
  mock.emit('TouchMove',{touches:[down],changedTouches:[{...down,screenX:112}]});
  mock.emit('TouchEnd',{touches:[],changedTouches:[down]});
  assert.equal(runtime.snapshot().phase,'select');
});

test('actual standalone game.js bundle runs in native-shaped host globals without DOM', async t => {
  const dir=await mkdtemp(join(tmpdir(),'switchlane-native-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const output=await buildDouyin({outDir:dir});
  assert.deepEqual((await readdir(dir)).sort(),['game.js','game.json','project.config.json']);
  const manifest=JSON.parse(await readFile(join(dir,'game.json'),'utf8'));
  const project=JSON.parse(await readFile(join(dir,'project.config.json'),'utf8'));
  assert.equal(manifest.deviceOrientation,'portrait');
  assert.equal('appid' in project,false);
  const source=await readFile(join(dir,'game.js'),'utf8');
  const monorepoEngine=await readFile(new URL('../graybox/engine.mjs',import.meta.url));
  assert.equal(output.engineSha256,createHash('sha256').update(monorepoEngine).digest('hex'));
  const mock=nativeMock();
  runInNewContext(source,{GameGlobal:{tt:mock.tt,requestAnimationFrame:mock.raf,cancelAnimationFrame:mock.cancelRaf}});
  assert.equal(mock.count,1);
  mock.press('start'); mock.press('direct'); mock.advance(2000);
  mock.press('scenarioB'); mock.press('start'); mock.press('bank'); mock.advance(2000);
  const a=simulate({scenario:'A',seed:DEFAULT_SEED,action:'direct'});
  const b=simulate({scenario:'B',seed:DEFAULT_SEED,action:'bank'});
  assert.ok(mock.labels.includes(`得分 ${a.score} · 已过 1/2`));
  assert.ok(mock.labels.includes(`得分 ${b.score} · 已过 2/2`));
  await assert.rejects(buildDouyin({outDir:dir}),/empty/);
  await assert.rejects(buildDouyin({outDir:dir,appid:'unapproved'}),/output directory only/);
});

test('optional standalone bundle persists wins and only awards a hint from a completed ad after an explicit touch',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'switchlane-platform-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await assert.rejects(buildDouyin({outDir:dir,platformOptions:{enableTelemetry:true}}),/platform settings/);
  await buildDouyin({outDir:dir,platformOptions:{enableStorage:true,enableTelemetry:true,adUnitId:'fixture-ad'}});
  const source=await readFile(join(dir,'game.js'),'utf8');
  const mock=nativeMock(), storage=new Map(), sent=[];
  let close,adCalls=0,allowed=false;
  Object.assign(mock.tt,{
    getStorageSync:key=>storage.get(key),setStorageSync:(key,value)=>storage.set(key,value),
    reportAnalytics:(...args)=>sent.push(args),
    createRewardedVideoAd(){
      return {show(){adCalls++;},onClose:fn=>{close=fn;},offClose(){},onError(){},offError(){}};
    }
  });
  runInNewContext(source,{setTimeout,clearTimeout,GameGlobal:{tt:mock.tt,requestAnimationFrame:mock.raf,cancelAnimationFrame:mock.cancelRaf,gfTelemetryConsent:()=>allowed}});
  mock.press('start');mock.press('direct');mock.advance(2000);
  assert.equal(adCalls,0);assert.equal(sent.length,0);
  assert.ok(mock.labels.includes('看广告获提示'));
  mock.press('bank');assert.equal(adCalls,1);close({isEnded:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(mock.labels.includes('提示：这条线可直行'),false);
  mock.press('bank');assert.equal(adCalls,2);close({isEnded:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(mock.labels.includes('提示：这条线可直行'));
  allowed=true;mock.press('direct');mock.press('direct');mock.advance(2000);
  assert.equal(sent.length,1);
  assert.ok([...storage.values()].some(v=>JSON.parse(JSON.parse(v).payload).game.data?.wins.includes('A')));
});
