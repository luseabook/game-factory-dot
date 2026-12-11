import {legalBlueprintActions,simulateBlueprint} from "../blueprint-engine/index.mjs";
import {expectedReplay,int,isObject,same,visibleState} from "./plan.mjs";

export const AUDIO_CAPTURE_PROFILE="chromium-pulseaudio-private-monitor-v1";
export const AUDIO_MEDIA_TYPE="application/vnd.factory.pcm-s16le";
export const AUDIO_RATE=48000;
export const AUDIO_CASES=Object.freeze(["reference","reward","nonreward","idle","muted"]);
export const AUDIO_SCOPE="RENDERED_DIGITAL_LOOPBACK_ONLY";
export const audioPath=id=>`audio-${id}.s16le`;
const exact=(x,keys)=>isObject(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const idx=(x,i)=>x[Math.min(Math.max(i,0),x.length-1)];

// The fixture is registered from rules and the locked seeds before capture.
// The real browser independently has to produce the corresponding HUD transitions.
export function deriveAudioFixture(plan){
  for(const seed of plan.seeds){
    const bp=plan.blueprint,trajectory=expectedReplay(bp,{seed,policy:"SKILL"}).trace;
    for(let n=0;n<Math.min(trajectory.length,36);n++){
      const prefix=trajectory.slice(0,n).map(f=>f.action);
      const state=simulateBlueprint(bp,{seed,inputs:prefix}),before=visibleState(state);
      const outcomes=legalBlueprintActions(bp,state).map(action=>
        ({action,visible:visibleState(simulateBlueprint(bp,{seed,inputs:[...prefix,action]}))}));
      const rewarding=outcomes.find(r=>r.visible.progress>before.progress&&!r.visible.completed) ??
        outcomes.find(r=>r.visible.progress>before.progress);
      const neutral=outcomes.find(r=>r.visible.progress<=before.progress&&!r.visible.completed) ??
        outcomes.find(r=>r.visible.progress<=before.progress);
      if(rewarding&&neutral){
        return {seed,prefix,rewardAction:rewarding.action,nonrewardAction:neutral.action,before,
          rewardAfter:rewarding.visible,nonrewardAfter:neutral.visible};
      }
    }
  }
  return null;
}

function dbfs(x){return Math.round(Math.max(-120,20*Math.log10(Math.max(1e-6,x)))*10)/10;}
function averageSquares(buf,from,to){
  if(to<=from)return 0;
  let sq=0;
  for(let i=from;i<to;i++){const x=buf.readInt16LE(i*2)/32768;sq+=x*x;}
  return Math.sqrt(sq/(to-from));
}
function frequency(buf,from,to){
  let bestFreq=0,bestPower=0;
  // Goertzel scan in the audited simple synthesized-cue band; no self-reported note events.
  for(let hz=150;hz<=2000;hz+=10){
    const f=2*Math.cos(2*Math.PI*hz/AUDIO_RATE);
    let p=0,q=0;
    for(let i=from;i<to;i++){const r=buf.readInt16LE(i*2)+f*p-q;q=p;p=r;}
    const power=p*p+q*q-f*p*q;
    if(power>bestPower){bestPower=power;bestFreq=hz;}
  }
  return bestFreq;
}
function analyze(buf,offset){
  const n=buf.length/2,interval=960;
  const baselineSamples=Math.min(offset,4800);
  const baseline=dbfs(averageSquares(buf,offset-baselineSamples,offset));
  const frames=[];
  let windowPeakDbfs=-120;
  for(let j=offset;j+interval<=Math.min(n,offset+38400);j+=interval){
    const level=dbfs(averageSquares(buf,j,j+interval));
    windowPeakDbfs=Math.max(windowPeakDbfs,level);
    if(level>=-52&&level>=baseline+10){
      frames.push({ms:Math.round((j-offset)*1000/AUDIO_RATE),dbfs:level,hz:frequency(buf,j,j+interval)});
    }
  }
  const on=frames[0]?.ms??null,peak=Math.max(-120,...frames.map(x=>x.dbfs));
  const freq=frames.map(x=>x.hz),middle=[...freq].sort((a,b)=>a-b);
  const rise=freq.length>=4?idx(freq,-1+freq.length)-idx(freq,0):0;
  return {baselineDbfs:baseline,peakDbfs:peak,windowPeakDbfs,onsetMs:on,activeWindows:frames.length,
    firstHz:freq[0]??null,lastHz:freq.at(-1)??null,medianHz:middle[Math.floor(middle.length/2)]??null,
    trendHz:rise};
}
const oneOfKnown={AUDIO_REWARD_MISSING:"在第一项真实目标奖励后接入可听的独立提示音，核对 Web Audio 是否在用户手势后启用。",
  AUDIO_NOT_CAUSAL:"让有效奖励提示和落空/失败提示的声音轮廓明显不同，并除去空等时误响。",
  AUDIO_MUTE_MISSING:"提供可用的声音开关，并在实际静音输出中复测完成奖励的同一输入。",
  AUDIO_MUTED_LEAK:"静音后停止当前音与后续音，复测同一成功输入不应输出游戏提示音。",
  AUDIO_CUE_LATE:"缩短有效输入到数字声音输出的路径；同时核对调度、播放和采集时基。",
  AUDIO_FIXTURE_MISSING:"在已锁定种子中设计可复现的奖励/落空选择，并重做同初态音频对照。",
  AUDIO_REPLAY_MISMATCH:"核对声音实验实际画面与锁定的同种子输入；不得仅靠脚本自报奖励成功。"};
export function audioFindings(codes){
  return codes.map(code=>({code,title:"声音对照未通过",next:oneOfKnown[code]??"在已验证音频采集环境复测。"}));
}

/** Recomputes the digital gate from PCM and verified input/output context, never a worker opinion. */
export function inspectAudio(plan,evidence,files){
  if(evidence===null||evidence===undefined)return {status:"NOT_COLLECTED",scope:AUDIO_SCOPE};
  const expected=deriveAudioFixture(plan),need=(ok,msg)=>{if(!ok)throw new TypeError(msg);};
  need(exact(evidence,["profile","fixture","cases"])&&evidence.profile===AUDIO_CAPTURE_PROFILE,"Unknown audio capture contract");
  if(expected===null){
    need(evidence.fixture===null&&Array.isArray(evidence.cases)&&evidence.cases.length===0&&files.size===0,
      "No controlled audible comparison for these locked seeds");
    return {status:"REWORK_RECOMMENDED",scope:AUDIO_SCOPE,failureCodes:["AUDIO_FIXTURE_MISSING"],
      findings:audioFindings(["AUDIO_FIXTURE_MISSING"])};
  }
  need(same(evidence.fixture,expected)&&Array.isArray(evidence.cases)&&evidence.cases.length===AUDIO_CASES.length,
    "Audio compare must match pre-derived build and seed");
  const out={},failure=new Set();
  for(const [i,actual] of evidence.cases.entries()){
    const id=AUDIO_CASES[i],raw=files.get(audioPath(id));
    need(exact(actual,["id","path","action","muteObserved","before","after","sampleOffset","sampleRate","channels"])&&
      actual.id===id&&actual.path===audioPath(id)&&actual.sampleRate===AUDIO_RATE&&actual.channels===1&&
      raw?.length%2===0&&int(raw.length/2,35000,85000)&&int(actual.sampleOffset,3000,24000)&&
      raw.length/2-actual.sampleOffset>=31000,
      "Audio file, offset or scope invalid");
    const action=id==="reward"||id==="muted"?expected.rewardAction:id==="nonreward"?expected.nonrewardAction:null;
    need(actual.action===action,"Wrong input in causal audio comparison");
    if(id==="reference"){
      need(actual.before===null&&actual.after===null&&actual.muteObserved===null,"Reference probe is not game input");
    }else{
      need(typeof actual.muteObserved==="boolean"||actual.muteObserved===null,"Mute control observation invalid");
      need(isObject(actual.before)&&isObject(actual.after),"Missing actual game HUD around audio stimulus");
      const after=id==="idle"?expected.before:id==="nonreward"?expected.nonrewardAfter:expected.rewardAfter;
      if(!same(actual.before,expected.before)||!same(actual.after,after))failure.add("AUDIO_REPLAY_MISMATCH");
      if(id==="muted"&&actual.muteObserved!==true)failure.add("AUDIO_MUTE_MISSING");
      if((id==="reward"||id==="nonreward")&&actual.muteObserved===true)failure.add("AUDIO_REPLAY_MISMATCH");
    }
    out[id]=analyze(raw,actual.sampleOffset);
  }
  if(out.reference.activeWindows<3||out.reference.medianHz===null||Math.abs(out.reference.medianHz-440)>60||out.reference.peakDbfs<-40){
    return {status:"RETRY_INFRA",scope:AUDIO_SCOPE,failureCodes:["AUDIO_REFERENCE_UNHEARD"],
      findings:[{code:"AUDIO_REFERENCE_UNHEARD",title:"采集器未听到浏览器参考音",next:"检查专用浏览器输出和 PulseAudio 监听，再用相同构建重采。"}],
      measures:out,fixture:expected};
  }
  const {reward,nonreward,idle,muted}=out;
  if(reward.activeWindows<4||reward.peakDbfs<-44)failure.add("AUDIO_REWARD_MISSING");
  if(reward.onsetMs!==null&&reward.onsetMs>540)failure.add("AUDIO_CUE_LATE");
  if(Math.max(idle.windowPeakDbfs,idle.baselineDbfs)>-48||reward.activeWindows>=4&&
    (reward.trendHz<70||nonreward.activeWindows>=4&&nonreward.trendHz>=70))failure.add("AUDIO_NOT_CAUSAL");
  if(Math.max(muted.windowPeakDbfs,muted.baselineDbfs)>-52||muted.activeWindows>=2)failure.add("AUDIO_MUTED_LEAK");
  const failureCodes=[...failure];
  return {status:failureCodes.length?"REWORK_RECOMMENDED":"PASS",scope:AUDIO_SCOPE,
    measures:out,fixture:expected,failureCodes,findings:audioFindings(failureCodes)};
}
