import {legalBlueprintActions,simulateBlueprint} from '../blueprint-engine/rules.mjs';

/** Build a deterministic winning trace from only legal actions. Used in tests, never served. */
export function winningTrace(blueprint){
  if(blueprint.family==='sequence-memory'){
    let moves=[],sequence=[];
    for(let i=0;i<128;i++){
      const state=simulateBlueprint(blueprint,{inputs:moves});
      if(state.completed)return {moves,state};
      if(state.memoryStage==='preview'){
        sequence=state.offer.sequence;moves.push('begin');
      }else moves.push(sequence[state.cursor]);
    }
    throw new Error('Memory draft exceeded replay budget');
  }
  const seen=new Set(),queue=[[]];
  for(let i=0;i<queue.length;i++){
    const moves=queue[i],state=simulateBlueprint(blueprint,{inputs:moves});
    if(state.won)return {moves,state};
    if(state.completed)continue;
    const coords=blueprint.family==='route-choice'
      ? [state.turn,state.energy,state.delivered]:[state.turn,state.lane,state.lives,state.collected];
    if(seen.has(coords.join(',')))continue;
    seen.add(coords.join(','));
    for(const action of legalBlueprintActions(blueprint,state))queue.push([...moves,action]);
  }
  throw new Error('No winning trace for '+blueprint.family);
}
