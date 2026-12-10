import {createHash} from 'node:crypto';
import {blueprintActions,simulateBlueprint,validateBlueprint} from './rules.mjs';

const canon=value=>Array.isArray(value)?value.map(canon):value!==null&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canon(value[k])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
const lower=(options,risk)=>options.map(action=>({action,risk:risk(action)})).sort((a,b)=>a.risk-b.risk)[0].action;

function simpleContexts(bp,options) {
  return Array.from({length:96},(_,i)=>{
    const seed=(bp.seed+i)>>>0;
    if(bp.family==='sequence-memory'){
      const initial=simulateBlueprint(bp,{seed});
      return {seed,prefix:['begin'],preferred:initial.offer.sequence[0]};
    }
    const prefix=bp.family==='route-choice'&&i%2?['direct']:[];
    const start=simulateBlueprint(bp,{seed,inputs:prefix});
    let preferred;
    if(bp.family==='route-choice')preferred=start.offer.blocked&&start.energy>=start.offer.detourCost?'detour':'direct';
    else preferred=lower(options,action=>{
      const lane=Math.max(0,Math.min(bp.rules.lanes-1,start.lane+(action==='left'?-1:1)));
      return lane===start.offer.hazard?2:lane===start.offer.collect?0:1;
    });
    return {seed,prefix,preferred};
  });
}
function crateContexts(bp,options) {
  const queue=[[]],seen=new Set(),contexts=[];
  for(let index=0;index<queue.length&&seen.size<256;index++){
    const prefix=queue[index],seed=bp.seed;
    const start=simulateBlueprint(bp,{seed,inputs:prefix});
    const board=start.player+':'+start.crates.join(',');
    if(seen.has(board)||start.completed)continue;
    seen.add(board);
    const goalOptions=options.filter(action=>start.offer[action].docks);
    if(goalOptions.length===1)contexts.push({seed,prefix,preferred:goalOptions[0]});
    if(prefix.length>=7)continue;
    for(const action of blueprintActions['crate-push'])if(!start.offer[action].blocked)queue.push([...prefix,action]);
  }
  return contexts;
}

/** Fixed A/B choices plus a policy using visible state or remembered visible preview. */
export function deriveBlueprintProbe(raw,buildSha256) {
  const bp=validateBlueprint(raw);
  if(typeof buildSha256!=='string'||!/^[0-9a-f]{64}$/.test(buildSha256))return null;
  const pairs=bp.family==='crate-push'
    ?[['left','right'],['up','down'],['left','up'],['right','up'],['left','down'],['right','down']]
    :[bp.family==='route-choice'?['direct','detour']:bp.family==='sequence-memory'?['amber','jade']:['left','right']];
  for(const options of pairs){
    const winners=new Map();
    for(const {seed,prefix,preferred} of bp.family==='crate-push'?crateContexts(bp,options):simpleContexts(bp,options)) {
      if(!options.includes(preferred)||winners.has(preferred))continue;
      const initial=simulateBlueprint(bp,{seed,inputs:prefix});
      if(initial.completed)continue;
      const trials=options.map(choice=>({choice,outcome:simulateBlueprint(bp,{seed,inputs:[...prefix,choice]})}));
      if(trials[0].outcome.score===trials[1].outcome.score)continue;
      const optimal=trials[0].outcome.score>trials[1].outcome.score?trials[0]:trials[1];
      if(optimal.choice!==preferred)continue;
      const record=(choice,outcome,kind)=>({choice,progress:outcome.score-initial.score,
        evidenceSha256:digest({seed,prefix,choice,kind,outcome})});
      winners.set(preferred,{id:'case-'+(winners.size+1),seed,initialSha256:digest(initial),
        controlsSha256:digest({budget:1,options,prefix}),expected:preferred,
        fixed:trials.map(t=>record(t.choice,t.outcome,'fixed')),
        adaptive:record(preferred,simulateBlueprint(bp,{seed,inputs:[...prefix,preferred]}),'policy-using-visible-state')});
      if(winners.size===2) {
        return {artifactSha256:buildSha256,reference:'local:deterministic-blueprint-branch-probe-v1',options,scenarios:[...winners.values()]};
      }
    }
  }
  return null;
}
