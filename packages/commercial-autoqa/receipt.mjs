import {createPrivateKey,createPublicKey,sign,verify} from "node:crypto";
import {inflateSync} from "node:zlib";
import {
  CAPTURE_SCOPE,canonical,digest,hash,int,isHash,isId,isObject,sameBinding,validatePlan,
} from "./plan.mjs";
import {AUDIO_CASES,AUDIO_MEDIA_TYPE,audioPath,inspectAudio} from "./audio.mjs";

const format="factory-autoqa-capture-v1";
const maxFile=512*1024;
const maxTotal=5*1024*1024;
const supportErrors = new Set(["BROWSER_UNAVAILABLE","CAPTURE_TIMEOUT","COLLECTOR_FAILED","SCREENSHOT_FAILED","AUDIO_CAPTURE_UNAVAILABLE"]);
const audioPaths=new Set(AUDIO_CASES.map(audioPath));
const pngMagic=Buffer.from([137,80,78,71,13,10,26,10]);
export class ReceiptError extends Error {
  constructor(message){super(message);this.name="ReceiptError";this.code="AUTOQA_RECEIPT_UNVERIFIED";}
}
const need=(condition,message)=>{if(!condition)throw new ReceiptError(message)};
const keyId=key=>hash(key.export({type:"spki",format:"der"}));
function exact(x,keys) {return isObject(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));}
function bytesFrom64(s) {
  need(typeof s==="string"&&s.length<=Math.ceil(maxFile/3)*4&&/^[A-Za-z0-9+\/]+={0,2}$/.test(s),
    "Invalid frame encoding");
  const bytes=Buffer.from(s,"base64");
  need(bytes.length>0&&bytes.length<=maxFile&&bytes.toString("base64")===s,"Invalid frame encoding");
  return bytes;
}
const crcTable=Array.from({length:256},(_,i)=>{
  let n=i;
  for(let j=0;j<8;j++)n=(n&1)?0xedb88320^(n>>>1):n>>>1;
  return n>>>0;
});
function crc32(bytes) {
  let n=0xffffffff;
  for(const b of bytes)n=(n>>>8)^crcTable[(n^b)&255];
  return (n^0xffffffff)>>>0;
}
export function validPng(bytes,viewport) {
  if(bytes.length<65||!bytes.subarray(0,8).equals(pngMagic))return false;
  let pos=8,ihdr=null,ended=false,chunks=0;
  const encoded=[];
  while(pos+12<=bytes.length&&!ended){
    const size=bytes.readUInt32BE(pos),name=bytes.toString("ascii",pos+4,pos+8),end=pos+12+size;
    if(end>bytes.length||size>maxFile||++chunks>80||
      crc32(bytes.subarray(pos+4,end-4))!==bytes.readUInt32BE(end-4))return false;
    const content=bytes.subarray(pos+8,end-4);
    if(!ihdr&&name!=="IHDR")return false;
    if(name==="IHDR"){
      if(ihdr||size!==13||content.readUInt32BE(0)!==viewport.width||
        content.readUInt32BE(4)!==viewport.height||content[8]!==8||
        ![2,6].includes(content[9])||content[10]!==0||content[11]!==0||content[12]!==0)return false;
      ihdr=content;
    }
    if(name==="IDAT")encoded.push(content);
    if(name==="IEND"){if(size!==0||encoded.length===0)return false;ended=true;}
    pos=end;
  }
  if(!ended||pos!==bytes.length||!ihdr)return false;
  const stride=viewport.width*(ihdr[9]===6?4:3)+1,total=stride*viewport.height;
  try{
    const out=inflateSync(Buffer.concat(encoded),{maxOutputLength:total});
    if(out.length!==total)return false;
    for(let i=0;i<out.length;i+=stride)if(out[i]>4)return false;
    return true;
  }catch{return false;}
}

export function createReceipt({plan,observedAt,browser,runs=[],frames={},audio=null,audioFiles={},failure=null,signingKey}) {
  const checked=validatePlan(plan);
  const key=signingKey?.type==="private"?signingKey:createPrivateKey(signingKey);
  need(key.asymmetricKeyType==="ed25519","Independent Ed25519 capture key required");
  const pub=createPublicKey(key);
  const entries=[...Object.entries(frames),...Object.entries(audioFiles)];
  const files=Object.fromEntries(entries.map(([name,buf])=>[name,Buffer.from(buf).toString("base64")]));
  const facts=entries.sort(([a],[b])=>a<b?-1:a>b?1:0).map(([path,buf])=>
    ({path,mediaType:audioPaths.has(path)?AUDIO_MEDIA_TYPE:"image/png",bytes:buf.byteLength,sha256:hash(buf)}));
  const manifest={format,scope:CAPTURE_SCOPE,kind:failure?"COLLECTOR_FAILURE":"CHROMIUM_CAPTURE",
    runId:checked.runId,planSha256:digest(checked),binding:checked.binding,observedAt,browser,runs,files:facts,failure,
    ...(audio!==null?{audio}:{})};
  return {manifest,signature:{algorithm:"Ed25519",keyId:keyId(pub),
    value:sign(null,Buffer.from(canonical(manifest)),key).toString("base64url")},files};
}

function visible(v, family) {
  need(exact(v,["turn","turnLimit","target","progress","resource","lane","offer","completed","result"]) &&
      int(v.turn,0,64)&&int(v.turnLimit,1,64)&&v.turn<=v.turnLimit&&int(v.target,1,10000)&&
      int(v.progress,0,10000)&&int(v.resource,0,10000)&&typeof v.completed==="boolean"&&
      (v.lane===null||int(v.lane,0,100)),"Invalid visible state");
  if(v.completed){
    need(v.offer===null&&exact(v.result,["won","score","turn"])&&
      typeof v.result.won==="boolean"&&int(v.result.score,0,1000000)&&v.result.turn===v.turn,
    "Invalid displayed result");
  }else{
    need(v.result===null&&isObject(v.offer)&&
      Buffer.byteLength(canonical(v.offer))<=2000,"Invalid visible offer");
    if(family==="dodge-collect")need(exact(v.offer,["hazard","collect"])&&
      int(v.offer.hazard,0,4)&&int(v.offer.collect,0,4),"Invalid lane display");
    if(family==="route-choice")need(exact(v.offer,["blocked","directCost","detourCost"])&&
      typeof v.offer.blocked==="boolean"&&v.offer.directCost===2&&v.offer.detourCost===4,"Invalid route display");
  }
}
function validateRuns(plan,manifest,paths) {
  need(Array.isArray(manifest.runs)&&manifest.runs.length===plan.cases.length,"Incomplete browser case matrix");
  const allowed=["left","stay","right","direct","detour","up","down","begin","amber","jade","azure","violet"];
  for(let i=0;i<plan.cases.length;i++){
    const run=manifest.runs[i],expected=plan.cases[i];
    need(exact(run,["id","seed","policy","initial","terminal","trace","idleElapsedMs","overflowPx","pageErrors"])&&
      run.id===expected.id&&run.seed===expected.seed&&run.policy===expected.policy,
      "Case is not bound to the plan");
    need(int(run.overflowPx,0,10000)&&Array.isArray(run.pageErrors)&&run.pageErrors.length<=8&&
      run.pageErrors.every(e=>typeof e==="string"&&e.length>0&&e.length<=250),"Invalid browser diagnostics");
    need(Array.isArray(run.trace)&&run.trace.length<=64,"Input count outside capture bounds");
    if(run.policy==="IDLE"){
      need(run.trace.length===0&&int(run.idleElapsedMs,plan.idleWindowMs,5000),"Idle evidence must observe a real no-input window");
    }else need(run.idleElapsedMs===null,"Non-idle case cannot claim an idle window");
    visible(run.initial,plan.blueprint.family);visible(run.terminal,plan.blueprint.family);
    let latest=0;
    for(const frame of run.trace){
      need(exact(frame,["action","atMs","visible"])&&allowed.includes(frame.action)&&
        int(frame.atMs,latest,120000),"Invalid signed input trace");
      visible(frame.visible,plan.blueprint.family);
      latest=frame.atMs;
    }
    need(paths.has(run.id+"-start.png")&&paths.has(run.id+"-end.png"),"Missing exact start and end frames");
  }
  need(paths.size===plan.cases.length*2,"Unexpected browser frames");
}

export function verifyReceipt(receipt,{plan,verificationKey,now=Date.now()}) {
  const checked=validatePlan(plan);
  need(exact(receipt,["manifest","signature","files"]),"Malformed browser capture envelope");
  const {manifest:m,signature:s,files}=receipt;
  const audioPresent=isObject(m)&&Object.hasOwn(m,"audio");
  need(exact(m,["format","scope","kind","runId","planSha256","binding","observedAt","browser","runs","files","failure",
    ...(audioPresent?["audio"]:[])])&&
    m.format===format&&m.scope===CAPTURE_SCOPE&&["CHROMIUM_CAPTURE","COLLECTOR_FAILURE"].includes(m.kind)&&
    m.runId===checked.runId&&m.planSha256===digest(checked)&&sameBinding(m.binding,checked.binding),
    "Browser manifest is not bound to this plan and build");
  need(int(m.observedAt,checked.createdAt,now+10000)&&now-checked.createdAt<=24*60*60*1000,
    "Expired or implausible capture timestamp");
  need(exact(s,["algorithm","keyId","value"])&&s.algorithm==="Ed25519"&&isHash(s.keyId)&&
    typeof s.value==="string"&&/^[A-Za-z0-9_-]{86}$/.test(s.value),"Malformed capture signature");
  let key;
  try{key=verificationKey?.type==="public"?verificationKey:createPublicKey(verificationKey);}
  catch{throw new ReceiptError("No independently pinned capture key");}
  const sig=Buffer.from(s.value,"base64url");
  need(key.asymmetricKeyType==="ed25519"&&keyId(key)===s.keyId&&sig.length===64&&
    sig.toString("base64url")===s.value&&verify(null,Buffer.from(canonical(m)),key,sig),
    "Invalid capture signature");
  need(isObject(files)&&Array.isArray(m.files)&&m.files.length<=23&&Object.keys(files).length===m.files.length,
    "Frame count does not match receipt");
  if(m.kind==="COLLECTOR_FAILURE"){
    need(m.browser===null&&!audioPresent&&Array.isArray(m.runs)&&m.runs.length===0&&m.files.length===0&&
      exact(m.failure,["code"])&&supportErrors.has(m.failure.code),"Collector failure cannot certify captured gameplay");
    return {manifest:m,receiptSha256:digest({manifest:m,signature:s}),evidenceSha256:digest(m),frameHashes:[]};
  }
  need(m.failure===null&&exact(m.browser,["engine","version","viewport","touch","headless"])&&
    m.browser.engine==="Chromium"&&typeof m.browser.version==="string"&&/^[0-9]+(?:\.[0-9]+){1,4}$/.test(m.browser.version)&&
    m.browser.touch===true&&m.browser.headless===true&&exact(m.browser.viewport,["width","height"])&&
    m.browser.viewport.width===checked.viewport.width&&m.browser.viewport.height===checked.viewport.height,
    "Expected measured Chromium mobile emulation, not device evidence");
  need(!checked.audioRequired||audioPresent,"Required audio comparison is missing");
  const paths=new Set(), pcmFiles=new Map(), frameHashes=[],audioHashes=[];
  let total=0;
  for(const item of m.files){
    const isAudio=typeof item?.path==="string"&&audioPaths.has(item.path);
    need(exact(item,["path","mediaType","bytes","sha256"])&&
      typeof item.path==="string"&&(isAudio?audioPresent:/^seed-[1-3]-(?:idle|random|skill)-(?:start|end)\.png$/.test(item.path))&&
      !paths.has(item.path)&&!pcmFiles.has(item.path)&&Object.hasOwn(files,item.path)&&
      item.mediaType===(isAudio?AUDIO_MEDIA_TYPE:"image/png")&&
      int(item.bytes,1,maxFile)&&isHash(item.sha256),"Malformed frame manifest");
    total+=item.bytes;
    need(total<=maxTotal,"Capture attachment budget exceeded");
    const bytes=bytesFrom64(files[item.path]);
    need(bytes.length===item.bytes&&hash(bytes)===item.sha256&&
      (isAudio?bytes.length%2===0:validPng(bytes,checked.viewport)),
      "Captured bytes do not match SHA-256, PCM or PNG structure");
    const facts={path:item.path,sha256:item.sha256,bytes:item.bytes};
    if(isAudio){pcmFiles.set(item.path,bytes);audioHashes.push(facts);}
    else{paths.add(item.path);frameHashes.push(facts);}
  }
  validateRuns(checked,m,paths);
  let audio;
  try{
    audio=inspectAudio(checked,audioPresent?m.audio:null,pcmFiles);
    need(!checked.audioRequired||audio.status!=="NOT_COLLECTED","Required audio measurements absent");
  }catch(e){throw new ReceiptError("Audio does not match the locked capture: "+e.message);}
  return {manifest:m,receiptSha256:digest({manifest:m,signature:s}),evidenceSha256:digest(m),
    frameHashes,audio,audioHashes};
}
