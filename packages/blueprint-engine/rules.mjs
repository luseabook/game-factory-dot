export const BLUEPRINT_SCHEMA_VERSION = 1;
export const BLUEPRINT_RULESET_ID = 'micro-games-rules-v1';
export const families = Object.freeze(['dodge-collect','route-choice']);
export const blueprintActions = Object.freeze({
  'dodge-collect': Object.freeze(['left','stay','right']),
  'route-choice': Object.freeze(['direct','detour']),
});

export class BlueprintError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BlueprintError';
    this.code = code;
  }
}

function exactKeys(value, fields, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
      || ![null,Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new BlueprintError('INVALID_BLUEPRINT', path+' must be a JSON object.');
  }
  const keys=Reflect.ownKeys(value);
  if (keys.length!==fields.length || keys.some(key=>typeof key!=='string'||!fields.includes(key))) {
    throw new BlueprintError('UNKNOWN_BLUEPRINT_FIELD', path+' fields do not match the schema.');
  }
  for (const field of fields) {
    const property=Object.getOwnPropertyDescriptor(value,field);
    if (!property || !property.enumerable || !Object.prototype.hasOwnProperty.call(property,'value')) {
      throw new BlueprintError('INVALID_BLUEPRINT',path+'.'+field+' must be a JSON value.');
    }
  }
}

function bounded(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value<min || value>max) {
    throw new BlueprintError('INVALID_BLUEPRINT_RANGE', `${name} must be an integer within ${min}–${max}.`);
  }
  return value;
}
const checkSeed = seed => bounded(seed,0,0xffffffff,'seed');

/** Constrained JSON configuration; deliberately not an expression or plugin language. */
export function validateBlueprint(raw) {
  exactKeys(raw,['schemaVersion','id','title','family','seed','rules'],'blueprint');
  const {schemaVersion,id,title,family}=raw;
  if (schemaVersion!==BLUEPRINT_SCHEMA_VERSION) throw new BlueprintError('UNSUPPORTED_BLUEPRINT_SCHEMA','Unsupported blueprint schema.');
  if (typeof id!=='string' || !/^[a-z][a-z0-9-]{2,39}$/.test(id)) throw new BlueprintError('INVALID_BLUEPRINT_ID','Invalid blueprint identifier.');
  if (typeof title!=='string' || title!==title.trim() || [...title].length<1 || [...title].length>40
      || !/^[\p{L}\p{N} \u00b7\u3001\u3002-]+$/u.test(title)
      || !/[\p{L}\p{N}]/u.test(title)) {
    throw new BlueprintError('INVALID_BLUEPRINT_TITLE','Use 1–40 plain title characters.');
  }
  if (!families.includes(family)) throw new BlueprintError('UNKNOWN_BLUEPRINT_FAMILY','Unsupported game family.');
  const seed=checkSeed(raw.seed), r=raw.rules;
  let rules;
  if (family==='dodge-collect') {
    exactKeys(r,['lanes','turns','lives','target'],'rules');
    const turns=bounded(r.turns,6,20,'rules.turns');
    rules={lanes:bounded(r.lanes,3,5,'rules.lanes'),turns,lives:bounded(r.lives,1,4,'rules.lives'),
      target:bounded(r.target,1,turns,'rules.target')};
  } else {
    exactKeys(r,['rounds','startEnergy','maxEnergy','target','obstacleRate'],'rules');
    const rounds=bounded(r.rounds,4,12,'rules.rounds');
    const startEnergy=bounded(r.startEnergy,4,16,'rules.startEnergy');
    rules={rounds,startEnergy,maxEnergy:bounded(r.maxEnergy,startEnergy,24,'rules.maxEnergy'),
      target:bounded(r.target,1,rounds,'rules.target'),obstacleRate:bounded(r.obstacleRate,20,80,'rules.obstacleRate')};
  }
  return Object.freeze({schemaVersion,id,title,family,seed,rules:Object.freeze(rules)});
}

function mix(seed, step, salt) {
  let n=(seed+Math.imul((step+1)^salt,0x9e3779b9))|0;
  n=Math.imul(n^(n>>>16),0x7feb352d); n=Math.imul(n^(n>>>15),0x846ca68b);
  return (n^(n>>>16))>>>0;
}
function offer(blueprint,seed,turn) {
  const { family,rules }=blueprint;
  if (family==='dodge-collect') {
    const hazard=mix(seed,turn,0x82de)%rules.lanes;
    return {hazard,collect:(hazard+1+mix(seed,turn,0x5fb0)%(rules.lanes-1))%rules.lanes};
  }
  const blocked=turn===0?false:turn===1?true:mix(seed,turn,0x1b52)%100<rules.obstacleRate;
  return {blocked,directCost:2,detourCost:4,recharge:2};
}

function initial(blueprint, seed) {
  const {family,rules}=blueprint;
  const objective=family==='dodge-collect'?{lane:Math.floor(rules.lanes/2),lives:rules.lives,collected:0}
    :{energy:rules.startEnergy,delivered:0};
  return {family,seed,turn:0,turnLimit:rules.turns ?? rules.rounds,
    target:rules.target,stage:'playing',completed:false,won:false,score:0,
    offer:offer(blueprint,seed,0),...objective};
}

function applyInput(blueprint,state,action) {
  const {family,rules}=blueprint;
  const turn=state.turn+1;
  let score, outcome, update, completed, won;
  if (family==='dodge-collect') {
    const dx={left:-1,stay:0,right:1}[action];
    const lane=Math.max(0,Math.min(rules.lanes-1,state.lane+dx));
    const hit=lane===state.offer.hazard, picked=lane===state.offer.collect;
    const lives=state.lives-Number(hit), collected=state.collected+Number(picked);
    outcome=hit?'collision':picked?'collected':lane===state.lane&&dx!==0?'edge':'clear';
    score=collected*100+lives;
    completed=turn===state.turnLimit || lives===0;
    won=completed && lives>0 && collected>=state.target;
    update={lane,lives,collected};
  } else {
    const cost=action==='direct'?state.offer.directCost:state.offer.detourCost;
    const affordable=state.energy>=cost;
    const delivery=affordable && (action==='detour'||!state.offer.blocked);
    outcome=!affordable?'low-energy':delivery?'delivered':'blocked';
    const energy=Math.min(rules.maxEnergy,state.energy-(affordable?cost:0)+state.offer.recharge);
    const delivered=state.delivered+Number(delivery);
    score=delivered*100+energy;
    completed=turn===state.turnLimit;
    won=completed&&delivered>=state.target;
    update={energy,delivered};
  }
  return {...state,...update,turn,score,completed,won,stage:completed?'finished':'playing',
    offer:completed?null:offer(blueprint,state.seed,turn),action,outcome};
}

/** Bounded deterministic replay. Invalid/unused input is not silently counted as play. */
export function simulateBlueprint(raw, options={}) {
  const blueprint=validateBlueprint(raw);
  if (options===null || typeof options!=='object' || Array.isArray(options)
      || Object.keys(options).some(key=>!['inputs','seed'].includes(key))) {
    throw new BlueprintError('INVALID_PLAY_REQUEST','Unknown replay option.');
  }
  const seed=options.seed===undefined?blueprint.seed:checkSeed(options.seed);
  const inputs=options.inputs===undefined?[]:options.inputs;
  let state=initial(blueprint,seed);
  if (!Array.isArray(inputs) || inputs.length>state.turnLimit
      || Array.from(inputs).some(action=>!blueprintActions[blueprint.family].includes(action))) {
    throw new BlueprintError('INVALID_GAME_INPUT','Unexpected action or too many actions.');
  }
  const first = state;
  const history=[];
  for (const action of inputs) {
    if (state.completed) throw new BlueprintError('GAME_ALREADY_COMPLETE','This run already ended.');
    const seen=state.offer;
    state=applyInput(blueprint,state,action);
    history.push({turn:state.turn,action,offer:seen,outcome:state.outcome,score:state.score});
  }
  return {...state,initialOffer:first.offer,history};
}

export const blueprintExamples=Object.freeze({
  'dodge-collect':validateBlueprint({schemaVersion:1,id:'lumen-lanes',title:'萤光航道',family:'dodge-collect',seed:314159,
    rules:{lanes:3,turns:10,lives:3,target:5}}),
  'route-choice':validateBlueprint({schemaVersion:1,id:'parcel-routes',title:'投递岔路',family:'route-choice',seed:271828,
    rules:{rounds:8,startEnergy:8,maxEnergy:10,target:6,obstacleRate:52}}),
});
