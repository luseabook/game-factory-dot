export const BLUEPRINT_SCHEMA_VERSION = 1;
export const BLUEPRINT_RULESET_ID = 'micro-games-rules-v1';
export const families = Object.freeze(['dodge-collect','route-choice','crate-push','sequence-memory']);
export const blueprintActions = Object.freeze({
  'dodge-collect': Object.freeze(['left','stay','right']),
  'route-choice': Object.freeze(['direct','detour']),
  'crate-push': Object.freeze(['left','right','up','down']),
  'sequence-memory': Object.freeze(['begin','amber','jade','azure','violet']),
});
const colorActions=Object.freeze(['amber','jade','azure','violet']);
const directions=Object.freeze({left:[-1,0],right:[1,0],up:[0,-1],down:[0,1]});

export class BlueprintError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BlueprintError';
    this.code = code;
  }
}

export function exactKeys(value, fields, path) {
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
export const checkSeed = seed => bounded(seed,0,0xffffffff,'seed');

function crateGrid(value) {
  if (!Array.isArray(value)||value.length<5||value.length>9||typeof value[0]!=='string'||value[0].length<5||value[0].length>9) {
    throw new BlueprintError('INVALID_BLUEPRINT_LEVEL','The crate board must be 5–9 columns by 5–9 rows.');
  }
  const grid=Array.from(value),width=grid[0].length;
  if (grid.some(row=>typeof row!=='string'||row.length!==width||!/^[#.PBG+*]+$/.test(row))||
      grid.some((row,y)=>row[0]!=='#'||row[width-1]!=='#'||(y===0||y===grid.length-1)&&/[^#]/.test(row))) {
    throw new BlueprintError('INVALID_BLUEPRINT_LEVEL','Use supported crate tiles and surround the board with walls.');
  }
  const tiles=grid.join(''),player=[...tiles].filter(x=>x==='P'||x==='+').length;
  const boxes=[...tiles].filter(x=>x==='B'||x==='*').length,goals=[...tiles].filter(x=>['G','+','*'].includes(x)).length;
  if (player!==1||boxes<1||boxes>5||boxes!==goals||!tiles.includes('B')) {
    throw new BlueprintError('INVALID_BLUEPRINT_LEVEL','Use one player and one to five undelivered crates with matching marked bays.');
  }
  return Object.freeze(grid);
}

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
  } else if (family==='route-choice') {
    exactKeys(r,['rounds','startEnergy','maxEnergy','target','obstacleRate'],'rules');
    const rounds=bounded(r.rounds,4,12,'rules.rounds');
    const startEnergy=bounded(r.startEnergy,4,16,'rules.startEnergy');
    rules={rounds,startEnergy,maxEnergy:bounded(r.maxEnergy,startEnergy,24,'rules.maxEnergy'),
      target:bounded(r.target,1,rounds,'rules.target'),obstacleRate:bounded(r.obstacleRate,20,80,'rules.obstacleRate')};
  } else if (family==='crate-push') {
    exactKeys(r,['grid','moveLimit'],'rules');
    rules={grid:crateGrid(r.grid),moveLimit:bounded(r.moveLimit,6,60,'rules.moveLimit')};
  } else {
    exactKeys(r,['rounds','initialLength','maxMistakes','colors'],'rules');
    rules={rounds:bounded(r.rounds,3,6,'rules.rounds'),initialLength:bounded(r.initialLength,2,4,'rules.initialLength'),
      maxMistakes:bounded(r.maxMistakes,1,3,'rules.maxMistakes'),colors:bounded(r.colors,3,4,'rules.colors')};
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

function crateBoard(rules) {
  const tiles=[...rules.grid.join('')],walls=[],goals=[],crates=[];
  let player=-1;
  for (let i=0;i<tiles.length;i++) {
    if (tiles[i]==='#') walls.push(i);
    if (tiles[i]==='G'||tiles[i]==='+'||tiles[i]==='*') goals.push(i);
    if (tiles[i]==='B'||tiles[i]==='*') crates.push(i);
    if (tiles[i]==='P'||tiles[i]==='+') player=i;
  }
  return {width:rules.grid[0].length,height:rules.grid.length,player,walls,goals,crates};
}
export function crateOffer(state) {
  return Object.fromEntries(blueprintActions['crate-push'].map(action=>{
    const [dx,dy]=directions[action];
    const x=state.player%state.width+dx,y=Math.floor(state.player/state.width)+dy;
    const next=x+y*state.width,extra=x+dx+(y+dy)*state.width;
    const push=state.crates.includes(next);
    const blocked=x<0||x>=state.width||y<0||y>=state.height||state.walls.includes(next)||
      push&&(x+dx<0||x+dx>=state.width||y+dy<0||y+dy>=state.height||state.walls.includes(extra)||state.crates.includes(extra));
    return [action,{next,push,extra,blocked,docks:!blocked&&push&&state.goals.includes(extra)}];
  }));
}
export function crateCount(state) {return state.crates.filter(x=>state.goals.includes(x)).length;}
export function crateScore(state) {
  const distanceTo=(a,b)=>Math.abs(a%state.width-b%state.width)+Math.abs(Math.floor(a/state.width)-Math.floor(b/state.width));
  const distance=state.crates.reduce((sum,crate)=>sum+Math.min(...state.goals.map(goal=>distanceTo(crate,goal))),0);
  return crateCount(state)*100 + Math.max(0,60-distance);
}
export function memorySequence(blueprint,seed,round) {
  const {initialLength,colors}=blueprint.rules;
  return Array.from({length:initialLength+round-1},(_,i)=>
    colorActions[mix(seed,round*19+i,0x44ae)%colors]);
}
function memoryLimit(rules) {
  return rules.rounds*(rules.initialLength+1)+(rules.rounds*(rules.rounds-1))/2+rules.maxMistakes;
}

export function initial(blueprint, seed) {
  const {family,rules}=blueprint;
  if(family==='crate-push') {
    const state={family,seed,turn:0,turnLimit:rules.moveLimit,stage:'playing',completed:false,won:false,...crateBoard(rules)};
    return {...state,docked:crateCount(state),target:state.goals.length,score:crateScore(state),offer:crateOffer(state)};
  }
  if(family==='sequence-memory') {
    return {family,seed,turn:0,turnLimit:memoryLimit(rules),target:rules.rounds,stage:'playing',completed:false,won:false,
      round:1,memoryStage:'preview',cursor:0,remembered:0,mistakesLeft:rules.maxMistakes,score:rules.maxMistakes,
      offer:{sequence:memorySequence(blueprint,seed,1)}};
  }
  const objective=family==='dodge-collect'?{lane:Math.floor(rules.lanes/2),lives:rules.lives,collected:0}
    :{energy:rules.startEnergy,delivered:0};
  return {family,seed,turn:0,turnLimit:rules.turns ?? rules.rounds,
    target:rules.target,stage:'playing',completed:false,won:false,score:0,
    offer:offer(blueprint,seed,0),...objective};
}

export function applyInput(blueprint,state,action,protectedMove=false) {
  const {family,rules}=blueprint;
  const turn=state.turn+1;
  if (family==='crate-push') {
    const movement=state.offer[action];
    let update;
    if (movement.blocked&&protectedMove)return {...state,action,outcome:'shielded-wall'};
    if (movement.blocked) update={outcome:'crate-blocked'};
    else if(movement.push) update={player:movement.next,crates:state.crates.map(x=>x===movement.next?movement.extra:x).sort((a,b)=>a-b),
      outcome:movement.docks?'crate-docked':'crate-pushed'};
    else update={player:movement.next,outcome:'crate-walked'};
    const next={...state,...update,turn,action};
    const docked=crateCount(next),won=docked===state.target,completed=won||turn===state.turnLimit;
    return {...next,docked,won,completed,stage:completed?'finished':'playing',score:crateScore(next),offer:completed?null:crateOffer(next)};
  }
  if (family==='sequence-memory') {
    if (state.memoryStage==='preview') {
      if(action!=='begin') throw new BlueprintError('INVALID_GAME_INPUT','Reveal must end before the recall input.');
      return {...state,turn,action,memoryStage:'recall',outcome:'memory-begin',offer:{length:state.offer.sequence.length}};
    }
    if(!colorActions.slice(0,rules.colors).includes(action)) {
      throw new BlueprintError('INVALID_GAME_INPUT','This color is not a recall action.');
    }
    const sequence=memorySequence(blueprint,state.seed,state.round);
    const correct=action===sequence[state.cursor], cursor=state.cursor+Number(correct);
    const completedRound=cursor===sequence.length, won=completedRound&&state.round===state.target;
    if(!correct&&protectedMove)return {...state,action,outcome:'shielded-recall',offer:{length:sequence.length}};
    const mistakesLeft=state.mistakesLeft-Number(!correct), completed=won||mistakesLeft===0;
    const newRound=state.round+Number(completedRound&&!completed),remembered=state.remembered+Number(correct);
    const preview=completedRound&&!completed;
    return {...state,turn,action,round:newRound,cursor:preview?0:cursor,remembered,mistakesLeft,won,completed,
      stage:completed?'finished':'playing',memoryStage:preview?'preview':'recall',
      score:remembered*100+mistakesLeft,outcome:!correct?'memory-miss':completedRound?'memory-round':'memory-hit',
      offer:completed?null:preview?{sequence:memorySequence(blueprint,state.seed,newRound)}:{length:sequence.length}};
  }
  let score, outcome, update, completed, won;
  if (family==='dodge-collect') {
    const dx={left:-1,stay:0,right:1}[action];
    const lane=Math.max(0,Math.min(rules.lanes-1,state.lane+dx));
    const hit=lane===state.offer.hazard, picked=lane===state.offer.collect;
    const lives=state.lives-Number(hit&&!protectedMove), collected=state.collected+Number(picked);
    outcome=hit?(protectedMove?'shielded-collision':'collision'):picked?'collected':lane===state.lane&&dx!==0?'edge':'clear';
    score=collected*100+lives;
    completed=turn===state.turnLimit || lives===0;
    won=completed && lives>0 && collected>=state.target;
    update={lane,lives,collected};
  } else {
    const cost=action==='direct'?state.offer.directCost:state.offer.detourCost;
    const affordable=state.energy>=cost;
    const shielded=affordable&&protectedMove&&state.offer.blocked&&action==='direct';
    const delivery=affordable && (action==='detour'||!state.offer.blocked||shielded);
    outcome=!affordable?'low-energy':shielded?'shielded-delivery':delivery?'delivered':'blocked';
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

/** Stable set of currently consumable actions, used by runtime and evidence adapters. */
export function legalBlueprintActions(raw,state) {
  const blueprint=validateBlueprint(raw);
  const current=state||initial(blueprint,blueprint.seed);
  if(current.completed)return [];
  if(blueprint.family!=='sequence-memory')return [...blueprintActions[blueprint.family]];
  return current.memoryStage==='preview'?['begin']:colorActions.slice(0,blueprint.rules.colors);
}

export const blueprintExamples=Object.freeze({
  'dodge-collect':validateBlueprint({schemaVersion:1,id:'lumen-lanes',title:'萤光航道',family:'dodge-collect',seed:314159,
    rules:{lanes:3,turns:10,lives:3,target:5}}),
  'route-choice':validateBlueprint({schemaVersion:1,id:'parcel-routes',title:'投递岔路',family:'route-choice',seed:271828,
    rules:{rounds:8,startEnergy:8,maxEnergy:10,target:6,obstacleRate:52}}),
  'crate-push':validateBlueprint({schemaVersion:1,id:'night-dock',title:'夜班推箱',family:'crate-push',seed:161803,
    rules:{grid:['#########','#.......#','#.......#','#GB.P.BG#','#.......#','#.......#','#########'],moveLimit:20}}),
  'sequence-memory':validateBlueprint({schemaVersion:1,id:'echo-colors',title:'回声灯序',family:'sequence-memory',seed:141421,
    rules:{rounds:3,initialLength:2,maxMistakes:2,colors:4}}),
});
