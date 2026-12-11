import {createHash} from "node:crypto";
import {blueprintActions,simulateBlueprint,validateBlueprint} from "../blueprint-engine/index.mjs";

export const CAPTURE_SCOPE="CHROMIUM_SYNTHETIC_PLAY";
export const PLAN_VERSION="factory-chromium-replay-v1";
export const policies=Object.freeze(["IDLE","RANDOM","SKILL"]);
export const bindingFields=Object.freeze(["tenantId","ownerEpoch","projectId","versionId","artifactId","buildSha256","rulesetId"]);
export const isHash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
export const isId=x=>typeof x==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(x);
export const isObject=x=>x!==null&&typeof x==="object"&&!Array.isArray(x)&&
  [Object.prototype,null].includes(Object.getPrototypeOf(x));
export const int=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
export const hash=x=>createHash("sha256").update(x).digest("hex");
export function canonical(value) {
  if (value===null||typeof value==="string"||typeof value==="boolean"||
      typeof value==="number"&&Number.isFinite(value)) return JSON.stringify(value);
  if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
  if(isObject(value))return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonical(value[k])).join(",")+"}";
  throw new TypeError("Non-JSON evidence");
}
export const digest=x=>hash(canonical(x));
export const same=(a,b)=>canonical(a)===canonical(b);
export function sameBinding(a,b) {return isObject(a)&&isObject(b)&&bindingFields.every(k=>a[k]===b[k]);}
const rowsOf=(n,f)=>Array.from({length:n},(_,i)=>f(i));
const uint=x=>int(x,0,0xffffffff);
const directions=Object.freeze({left:[-1,0],right:[1,0],up:[0,-1],down:[0,1]});
export function cloneBinding(binding) {
  if(!isObject(binding)||!bindingFields.filter(k=>!["buildSha256","ownerEpoch"].includes(k)).every(k=>isId(binding[k]))||
     !int(binding.ownerEpoch,1,Number.MAX_SAFE_INTEGER)||!isHash(binding.buildSha256))throw new TypeError("Invalid build binding");
  return Object.fromEntries(bindingFields.map(k=>[k,binding[k]]));
}
export function makePlan({binding,blueprint,seeds,runId,createdAt,attempt=1,parentRunId=null,audioRequired=false}) {
  const scope=cloneBinding(binding);
  if(!Array.isArray(seeds)||seeds.length!==3||new Set(seeds).size!==3||!seeds.every(uint)||
      !isId(runId)||!int(createdAt,0,Number.MAX_SAFE_INTEGER)||!int(attempt,1,3)||
      (attempt===1?parentRunId!==null:!isId(parentRunId))||typeof audioRequired!=="boolean")throw new TypeError("Invalid plan parameters");
  const game=validateBlueprint(blueprint);
  return {format:PLAN_VERSION,scope:CAPTURE_SCOPE,runId,createdAt,attempt,parentRunId,binding:scope,
    sourceDigest:digest(game),blueprint:game,seeds:[...seeds],viewport:{width:390,height:844},idleWindowMs:350,
    ...(audioRequired?{audioRequired:true}:{}),
    cases:seeds.flatMap((seed,i)=>policies.map(policy=>({id:`seed-${i+1}-${policy.toLowerCase()}`,seed,policy})))};
}
export function validatePlan(plan) {
  const reference=makePlan({binding:plan?.binding,blueprint:plan?.blueprint,seeds:plan?.seeds,
    runId:plan?.runId,createdAt:plan?.createdAt,attempt:plan?.attempt,parentRunId:plan?.parentRunId,audioRequired:plan?.audioRequired});
  if(!same(reference,plan))throw new TypeError("Plan drift");
  return reference;
}

// Records only quantities exposed in the browser (text or accessible canvas description).
export function visibleState(state) {
  const dodge=state.family==="dodge-collect";
  const crate=state.family==="crate-push", memory=state.family==="sequence-memory";
  const offer=!state.offer?null:crate?
    {width:state.width,height:state.height,walls:state.walls,goals:state.goals,crates:state.crates,player:state.player}:memory?
    {stage:state.memoryStage,round:state.round,cursor:state.cursor,...state.offer}:
    dodge?{hazard:state.offer.hazard,collect:state.offer.collect}:
      {blocked:state.offer.blocked,directCost:2,detourCost:4};
  return {turn:state.turn,turnLimit:state.turnLimit,target:state.target,
    progress:crate?state.docked:memory?state.remembered:dodge?state.collected:state.delivered,
    resource:crate?state.turnLimit-state.turn:memory?state.mistakesLeft:dodge?state.lives:state.energy,
    lane:dodge?state.lane:null,offer,
    completed:state.completed,
    result:state.completed?{won:state.won,score:state.score,turn:state.turn}:null};
}

function prng(seed,index) {
  let n=(seed+Math.imul(index+1,0x9e3779b9))|0;
  n=Math.imul(n^(n>>>16),0x7feb352d);n=Math.imul(n^(n>>>15),0x846ca68b);
  return (n^(n>>>16))>>>0;
}
function crateAction(offer, context) {
  const {width,height,walls,goals,crates,player}=offer;
  const dist=(a,b)=>Math.abs(a%width-b%width)+Math.abs(Math.floor(a/width)-Math.floor(b/width));
  const wall=value=>value<0||walls.includes(value);
  const step=(cell,dx,dy)=>{
    const x=cell%width+dx,y=Math.floor(cell/width)+dy;
    return x<0||x>=width||y<0||y>=height?-1:y*width+x;
  };
  const seen=context.seen??(context.seen=new Map());
  const key=(p,b)=>p+":"+b.join(",");
  const current=key(player,crates);
  seen.set(current,(seen.get(current)??0)+1);
  const choices=Object.entries(directions).map(([a,[dx,dy]])=>{
    const next=step(player,dx,dy),pushed=crates.includes(next);
    const after=pushed?step(next,dx,dy):next;
    if(wall(next)||wall(after)||pushed&&crates.includes(after))return {a,score:-100000};
    const boxes=pushed?crates.map(cell=>cell===next?after:cell).sort((x,y)=>x-y):crates;
    const done=boxes.filter(cell=>goals.includes(cell)), openGoals=goals.filter(cell=>!done.includes(cell));
    const undone=boxes.filter(cell=>!done.includes(cell));
    let cost=0, corner=0;
    for(const cell of undone){
      cost+=Math.min(...openGoals.map(goal=>dist(cell,goal)));
      if((wall(step(cell,-1,0))||wall(step(cell,1,0)))&&
         (wall(step(cell,0,-1))||wall(step(cell,0,1))))corner++;
    }
    // Local visible preferences plus revisit avoidance, not a hidden-state solver.
    const near=undone.length?Math.min(...undone.map(cell=>dist(next,cell))):0;
    const score=done.length*50-cost*7-corner*180-near*2-(seen.get(key(next,boxes))??0)*35+(pushed?1:0);
    return {a,score};
  }).sort((a,b)=>b.score-a.score);
  return choices[0].a;
}
export function chooseAction(blueprint,policy,seed,visible,context={}) {
  if(visible.completed||policy==="IDLE")return null;
  const memory=blueprint.family==="sequence-memory";
  const actions=memory?(visible.offer.stage==="preview"?["begin"]:
    blueprintActions[blueprint.family].filter(x=>x!=="begin").slice(0,blueprint.rules.colors)):
    blueprintActions[blueprint.family];
  if(policy==="RANDOM")return actions[prng(seed^0xa544536b,visible.turn)%actions.length];
  if(policy!=="SKILL")throw new TypeError("Unknown policy");
  if(memory) {
    if(visible.offer.stage==="preview"){
      context.sequence=[...visible.offer.sequence];
      return "begin";
    }
    return context.sequence?.[visible.offer.cursor]??actions[0];
  }
  if(blueprint.family==="crate-push")return crateAction(visible.offer,context);
  if(blueprint.family==="route-choice")
    return visible.offer.blocked&&visible.resource>=visible.offer.detourCost?"detour":"direct";
  const ranked=actions.map((action,index)=>{
    const dx=action==="left"?-1:action==="right"?1:0;
    const lane=Math.max(0,Math.min(blueprint.rules.lanes-1,visible.lane+dx));
    return {action,index,risk:lane===visible.offer.hazard?2:lane===visible.offer.collect?0:1,
      centrality:Math.abs(lane-(blueprint.rules.lanes-1)/2)};
  }).sort((a,b)=>a.risk-b.risk||a.centrality-b.centrality||a.index-b.index);
  return ranked[0].action;
}

export function expectedReplay(blueprint,{seed,policy}) {
  let state=simulateBlueprint(blueprint,{seed});
  const initial=visibleState(state), trace=[], inputs=[],context={};
  while(policy!=="IDLE"&&!state.completed) {
    const action=chooseAction(blueprint,policy,seed,visibleState(state),context);
    inputs.push(action);state=simulateBlueprint(blueprint,{seed,inputs});
    trace.push({action,visible:visibleState(state)});
  }
  return {initial,trace,terminal:visibleState(state),progress:visibleState(state).progress-initial.progress};
}

const fix=Object.freeze({
  RUNTIME_ERROR:["修复浏览器运行异常","核对捕获日志中第一条页面错误；保留同一开局输入，修复后创建新版本再取证。"],
  REPLAY_MISMATCH:["修复实包与规则重放的差异","从首个结果不一致的回合核对输入、规则和界面真实显示；保留失配轨迹。"],
  IDLE_ADVANCES:["核对无输入自动推进","以原初态复测无输入窗口，修复自动推进或在量尺中明确扣除。"],
  SKILL_NOT_COMPLETED:["检查有效策略的通关窗口","对未完成的种子复盘资源和可达目标，打通同预算的有效路线。"],
  LOW_SKILL_DELTA:["提高选择对结果的影响","复盘技巧与随机策略净进展最接近的种子；用反转局势验证另一项选择的价值。"],
  LATE_REWARD:["把第一项有效反馈提前","在首次可操作后的 10 秒内验证由实际输入触发的首个目标进展。"],
  OVERFLOW:["修复移动视口溢出","复测 390×844 的操作控件和结算页，保留首尾真实截图。"],
});
export function recommendations(failureCodes) {
  return [...new Set(failureCodes)].map(code=>({code,title:fix[code]?.[0]??code,next:fix[code]?.[1]??"按原证据复查后再创建修订版本。"}));
}
function progressAt(run) {
  return run.terminal.progress-run.initial.progress;
}
/**
 * Applies a machine-only preflight rubric to signed real browser observations.
 * Pass does not replace independent review, genuine player study, or licensing.
 */
export function evaluateCapture(plan,runs) {
  const failures=new Set(), mismatches=[];
  for(const [i,run] of runs.entries()){
    const test=plan.cases[i], expected=expectedReplay(plan.blueprint,test);
    if(run.pageErrors.length) failures.add("RUNTIME_ERROR");
    if(run.overflowPx>1)failures.add("OVERFLOW");
    if(test.policy==="IDLE"&&!same(run.initial,run.terminal))failures.add("IDLE_ADVANCES");
    const seen=run.trace.map(({action,visible})=>({action,visible}));
    if(!same(run.initial,expected.initial)||!same(seen,expected.trace)||!same(run.terminal,expected.terminal)){
      failures.add("REPLAY_MISMATCH");
      mismatches.push({caseId:run.id,firstDifferentTurn:!same(run.initial,expected.initial)?0:
        rowsOf(Math.max(expected.trace.length,seen.length),i=>i).find(i=>!expected.trace[i]||
          !seen[i]||!same(expected.trace[i],seen[i]))+1||run.terminal.turn});
    }
  }
  const select=policy=>runs.filter(r=>r.policy===policy);
  const scored=(entries)=>entries.map(progressAt), avg=arr=>arr.reduce((a,b)=>a+b,0)/arr.length;
  const idle=select("IDLE"), random=select("RANDOM"), skill=select("SKILL");
  const idleNet=scored(idle), randomNet=scored(random).map((v,i)=>v-Math.max(0,idleNet[i])),
    skillNet=scored(skill).map((v,i)=>v-Math.max(0,idleNet[i]));
  const ratio=avg(skillNet)/Math.max(1,avg(randomNet));
  const wins=skill.filter(r=>r.terminal.result?.won===true).length;
  const firstRewardMs=skill.map(r=>r.trace.find(e=>e.visible.progress>r.initial.progress)?.atMs??null);
  if(wins!==skill.length)failures.add("SKILL_NOT_COMPLETED");
  if(ratio<1.6)failures.add("LOW_SKILL_DELTA");
  if(firstRewardMs.some(t=>t===null||t>10000))failures.add("LATE_REWARD");
  const parts={
    replay:(!failures.has("REPLAY_MISMATCH")&&!failures.has("RUNTIME_ERROR")&&!failures.has("IDLE_ADVANCES"))?35:0,
    distinction:Math.round(30*Math.max(0,Math.min(1,ratio/2.5))),
    completion:Math.round(20*wins/skill.length),
    interaction:(!failures.has("OVERFLOW")&&!failures.has("LATE_REWARD"))?15:0,
  };
  const failureCodes=[...failures];
  return {status:failureCodes.length?"REWORK_RECOMMENDED":"PASS_FOR_REVIEW",scope:CAPTURE_SCOPE,
    machineScore:Object.values(parts).reduce((a,b)=>a+b,0),parts,
    metrics:{skillNetProgress:skillNet,randomNetProgress:randomNet,idleNetProgress:idleNet,ratio,
      skillWins:wins,idleWins:idle.filter(r=>r.terminal.result?.won===true).length,firstRewardMs},
    failureCodes,mismatches,findings:recommendations(failureCodes),
    notMeasured:["human_fun","market_retention","audio_causality","device_fps","cross_session_growth","platform_or_legal_approval"],
  };
}
