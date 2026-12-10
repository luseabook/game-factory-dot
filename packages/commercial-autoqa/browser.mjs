import {createServer} from "node:http";
import {createPrivateKey,createPublicKey} from "node:crypto";
import {once} from "node:events";
import {createRequire} from "node:module";
import {performance} from "node:perf_hooks";
import {verifyArtifact} from "../blueprint-engine/index.mjs";
import {chooseAction,hash,validatePlan} from "./plan.mjs";
import {createReceipt} from "./receipt.mjs";

const require=createRequire(import.meta.url),mime={
  "/index.html":"text/html; charset=utf-8","/game.js":"text/javascript; charset=utf-8","/style.css":"text/css; charset=utf-8",
};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const nums=s=>s.match(/\d+/g)?.map(Number)??[];
function parseRoute(display, blueprint, lane) {
  const [turn,turnLimit]=nums(display.round),[resource,progress,target]=nums(display.resources);
  if(![turn,turnLimit,resource,progress,target].every(Number.isSafeInteger))throw Error("Visible round/resources absent");
  const dodge=blueprint.family==="dodge-collect";
  const markers=dodge?/第 (\d+) 道有扰流，第 (\d+) 道有光点/.exec(display.offer):null;
  const offer=display.result!==null?null:dodge?(markers?{hazard:Number(markers[1])-1,collect:Number(markers[2])-1}:null):
    {blocked:display.offer.includes("直路有隔断"),directCost:2,detourCost:4};
  if(!offer&&!display.result)throw Error("Visible offer absent");
  return {turn,turnLimit,target,progress,resource,lane:dodge?lane:null,offer,
    completed:display.result!==null,result:display.result};
}
function parseCrate(display) {
  const [turn,turnLimit]=nums(display.round),[progress,target]=nums(display.resources);
  let offer=null;
  if(!display.result){
    const match=/(\d+) 列 × (\d+) 行；玩家 ([^；]+)；箱子 ([^；]+)；仓位 ([^；]+)；(.*?)。$/.exec(display.offer.trim());
    if(!match)throw Error("Accessible crate board absent");
    const [,nCols,nRows,player,crates,goals,inner]=match;
    const width=Number(nCols),height=Number(nRows);
    const cells=s=>[...s.matchAll(/\((\d+),(\d+)\)/g)]
      .map(([,x,y])=>(Number(y)-1)*width+Number(x)-1).sort((a,b)=>a-b);
    const walls=Array.from({length:width*height},(_,i)=>i).filter(i=>
      i%width===0||i%width===width-1||i<width||i>=width*(height-1)).concat(cells(inner)).sort((a,b)=>a-b);
    offer={width,height,walls,player:cells(player)[0],crates:cells(crates),goals:cells(goals)};
    if(!Number.isSafeInteger(offer.player)||offer.crates.length<1)throw Error("Visible crate state absent");
  }
  if(![turn,turnLimit,progress,target].every(Number.isSafeInteger))throw Error("Visible crate counters absent");
  return {turn,turnLimit,progress,target,resource:turnLimit-turn,lane:null,offer,result:display.result,completed:!!display.result};
}
const colors={琥珀:"amber",翡翠:"jade",天蓝:"azure",紫罗兰:"violet"};
function parseMemory(display,blueprint,turnCount) {
  const [round,target]=nums(display.round),[resource,progress]=nums(display.resources);
  const {rounds,initialLength,maxMistakes}=blueprint.rules;
  const turnLimit=rounds*(initialLength+1)+(rounds*(rounds-1))/2+maxMistakes;
  const turn=display.result?.turn??turnCount;
  let offer=null;
  if(!display.result){
    const preview=/可记灯序：([^。]+)。/.exec(display.offer);
    const recall=/复现第 (\d+)\/(\d+) 个颜色/.exec(display.offer);
    if(preview){
      const sequence=preview[1].split("、").map(word=>colors[word]);
      if(sequence.some(x=>!x))throw Error("Unrecognized displayed colors");
      offer={stage:"preview",round,cursor:0,sequence};
    }else if(recall)offer={stage:"recall",round,cursor:Number(recall[1])-1,length:Number(recall[2])};
    else throw Error("Visible memory prompt absent");
  }
  if(![round,target,resource,progress,turn].every(Number.isSafeInteger))throw Error("Visible memory counts absent");
  return {turn,turnLimit,target,progress,resource,lane:null,offer,result:display.result,completed:!!display.result};
}

/** Only plain visible DOM text or accessible game readout. No injected game state. */
async function observed(page,blueprint,lane,lockedSeed,turnCount) {
  const display=await page.evaluate(()=>{
    const txt=id=>document.getElementById(id)?.textContent??"";
    const result=document.querySelector('[data-testid="blueprint-result"]');
    const board=document.getElementById("board");
    return {seed:txt("seed"),round:txt("round"),resources:txt("resources"),
      offer:board?.getAttribute("aria-label")??"",
      result:result&&!result.hidden?{won:result.dataset.won==="true",score:Number(result.dataset.score),turn:Number(result.dataset.turn)}:null,
      overflowPx:Math.max(0,document.body.scrollWidth-document.documentElement.clientWidth)};
  });
  if(display.seed.trim()!==String(lockedSeed))throw Error("Readout seed differs from locked seed");
  const visible=blueprint.family==="crate-push"?parseCrate(display):
    blueprint.family==="sequence-memory"?parseMemory(display,blueprint,turnCount):
    parseRoute(display,blueprint,lane);
  return {visible,overflowPx:display.overflowPx};
}
async function collectCase({browser,artifactOrigin,plan,test}){
  const context=await browser.newContext({viewport:plan.viewport,hasTouch:true,isMobile:true,
    deviceScaleFactor:1,serviceWorkers:"block"});
  try{
    const page=await context.newPage();
    page.setDefaultTimeout(3500);
    await page.route("**/*",route=>{
      const q=new URL(route.request().url());
      if(q.origin===artifactOrigin&&Object.hasOwn(mime,q.pathname)&&route.request().method()==="GET")return route.continue();
      return route.abort();
    });
    const pageErrors=[];
    page.on("pageerror",e=>{if(pageErrors.length<8)pageErrors.push(String(e?.message??"Page error").slice(0,250)||"Page error")});
    const resp=await page.goto(`${artifactOrigin}/index.html?seed=${test.seed}`,
      {waitUntil:"domcontentloaded",timeout:6500});
    if(!resp?.ok())throw Error("Immutable build did not load");
    await page.getByTestId("blueprint-start").tap();
    const t0=performance.now();
    let lane=Math.floor((plan.blueprint.rules.lanes??0)/2);
    let obs=await observed(page,plan.blueprint,lane,test.seed,0),overflowPx=obs.overflowPx;
    const initial=obs.visible,frames={},trace=[],strategyContext={};
    try{frames[test.id+"-start.png"]=await page.screenshot({scale:"css",animations:"disabled"});}
    catch{throw Object.assign(new Error("Start screenshot failed"),{captureCode:"SCREENSHOT_FAILED"});}
    let idleElapsedMs=null;
    if(test.policy==="IDLE"){
      await sleep(plan.idleWindowMs+10);
      idleElapsedMs=Math.floor(performance.now()-t0);
      obs=await observed(page,plan.blueprint,lane,test.seed,0);
    }else{
      while(!obs.visible.completed&&trace.length<64){
        const action=chooseAction(plan.blueprint,test.policy,test.seed,obs.visible,strategyContext);
        await page.getByTestId("action-"+action).tap();
        if(plan.blueprint.family==="dodge-collect"){
          lane=Math.max(0,Math.min(plan.blueprint.rules.lanes-1,lane+({left:-1,stay:0,right:1}[action])));
        }
        obs=await observed(page,plan.blueprint,lane,test.seed,trace.length+1);
        overflowPx=Math.max(overflowPx,obs.overflowPx);
        trace.push({action,atMs:Math.floor(performance.now()-t0),visible:obs.visible});
        if(performance.now()-t0>110000)throw Object.assign(new Error("Capture time"),{captureCode:"CAPTURE_TIMEOUT"});
      }
    }
    try{frames[test.id+"-end.png"]=await page.screenshot({scale:"css",animations:"disabled"});}
    catch{throw Object.assign(new Error("End screenshot failed"),{captureCode:"SCREENSHOT_FAILED"});}
    return {run:{...test,initial,terminal:obs.visible,trace,idleElapsedMs,
      overflowPx:Math.max(overflowPx,obs.overflowPx),pageErrors},frames};
  }finally{await context.close();}
}

/** Executes only a verified, root-signed immutable package in an offline browser context. */
export async function captureRun({plan,artifact,artifactVerificationKey,captureSigningKey,
  executablePath=process.env.FACTORY_BROWSER_EXECUTABLE,now=()=>Date.now()}){
  const checked=validatePlan(plan);
  if(!verifyArtifact(artifact,{verificationKey:artifactVerificationKey})||
     checked.binding.buildSha256!==artifact.manifest.buildSha256||
     checked.binding.rulesetId!==artifact.manifest.rulesetId||
     checked.sourceDigest!==artifact.manifest.blueprintSha256) {
    throw Error("Unverified immutable artifact for this plan; nothing executed or signed");
  }
  const signingKey=captureSigningKey?.type==="private"?captureSigningKey:createPrivateKey(captureSigningKey);
  const signingPub=createPublicKey(signingKey);
  if(signingKey.asymmetricKeyType!=="ed25519"||
    hash(signingPub.export({type:"spki",format:"der"}))===artifact.signature.keyId) {
    throw Error("Capture evidence requires a different pinned signer from the build compiler");
  }
  function sealFailure(code) {
    return createReceipt({plan:checked,observedAt:now(),browser:null,failure:{code},
      signingKey});
  }
  let chromium;
  try{({chromium}=require("playwright"));}
  catch{return sealFailure("BROWSER_UNAVAILABLE");}
  let browser;
  try{browser=await chromium.launch({headless:true,timeout:8000,
    ...(executablePath?{executablePath}:{})});}
  catch{return sealFailure("BROWSER_UNAVAILABLE");}
  const server=createServer((req,res)=>{
    const q=new URL(req.url,"http://127.0.0.1"),mediaType=mime[q.pathname];
    if(req.method!=="GET"||!Object.hasOwn(mime,q.pathname)||!mediaType)
      return res.writeHead(404).end();
    return res.writeHead(200,{"Content-Type":mediaType,"Cache-Control":"no-store",
      "X-Content-Type-Options":"nosniff","Content-Security-Policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"})
      .end(artifact.files[q.pathname.slice(1)]);
  });
  try{
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const artifactOrigin="http://127.0.0.1:"+server.address().port;
    const runs=[],frames={};
    try{
      for(const item of checked.cases){
        const observed=await collectCase({browser,artifactOrigin,plan:checked,test:item});
        runs.push(observed.run);Object.assign(frames,observed.frames);
      }
    }catch(e){
      return sealFailure(e.captureCode??(e.name==="TimeoutError"?"CAPTURE_TIMEOUT":"COLLECTOR_FAILED"));
    }
    return createReceipt({plan:checked,observedAt:now(),
      browser:{engine:"Chromium",version:browser.version(),viewport:checked.viewport,touch:true,headless:true},
      runs,frames,signingKey});
  }finally{
    await browser.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
}
