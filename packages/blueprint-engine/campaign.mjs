import { BlueprintError, applyInput, checkSeed, crateCount, crateOffer, crateScore, exactKeys, initial, legalBlueprintActions, memorySequence, validateBlueprint } from './rules.mjs';

export const CAMPAIGN_SCHEMA_VERSION=1;
export const CAMPAIGN_LEVEL_IDS=/^[a-z][a-z0-9-]{2,39}$/;
export const CAMPAIGN_CLEAR_REWARD=2;
export const CAMPAIGN_UPGRADE_COST=3;
const CAMPAIGN_MAX_BALANCE=10000;
const campaignUpgradeNames=['shield','boost'];

function campaignInputError(message) {
  throw new BlueprintError('INVALID_CAMPAIGN_INPUT',message);
}

/** Production campaign source: pure data with strictly bounded, unique configurations. */
export function validateCampaign(raw) {
  exactKeys(raw,['schemaVersion','title','levels'],'campaign');
  if(raw.schemaVersion!==CAMPAIGN_SCHEMA_VERSION)throw new BlueprintError('UNSUPPORTED_CAMPAIGN_SCHEMA','Unsupported campaign schema.');
  if(typeof raw.title!=='string'||raw.title!==raw.title.trim()||[...raw.title].length>40
      ||!/^[\p{L}\p{N} \u00b7\u3001\u3002-]+$/u.test(raw.title)||!/[\p{L}\p{N}]/u.test(raw.title)){
    throw new BlueprintError('INVALID_CAMPAIGN_TITLE','Use 1–40 plain title characters.');
  }
  const source=raw.levels;
  if(!Array.isArray(source)||source.length<3||source.length>6||Reflect.ownKeys(source).length!==source.length+1){
    throw new BlueprintError('INVALID_CAMPAIGN_LEVELS','A campaign must have 3–6 sequential levels.');
  }
  const ids=new Set(), modelIds=new Set(), mechanics=new Set();
  let family;
  const levels=Array.from({length:source.length},(_,i)=>{
    const property=Object.getOwnPropertyDescriptor(source,i);
    if(!property?.enumerable||!Object.prototype.hasOwnProperty.call(property,'value')){
      throw new BlueprintError('INVALID_CAMPAIGN_LEVELS','Each level must be an explicit JSON object.');
    }
    const level=property.value;
    exactKeys(level,['id','blueprint'],'campaign.level');
    if(typeof level.id!=='string'||!CAMPAIGN_LEVEL_IDS.test(level.id)||ids.has(level.id)){
      throw new BlueprintError('INVALID_CAMPAIGN_LEVEL_ID','Each campaign level needs a unique identifier.');
    }
    ids.add(level.id);
    const blueprint=validateBlueprint(level.blueprint);
    if(family&&family!==blueprint.family)throw new BlueprintError('CAMPAIGN_FAMILY_MISMATCH','Campaign levels must use the same rules family.');
    family=blueprint.family;
    const fingerprint=JSON.stringify(blueprint.family==='crate-push'?blueprint.rules.grid:blueprint.rules);
    if(modelIds.has(blueprint.id)||mechanics.has(fingerprint)){
      throw new BlueprintError('CAMPAIGN_DUPLICATE_LEVEL','Do not reuse a level or swap only its title or seed.');
    }
    modelIds.add(blueprint.id);mechanics.add(fingerprint);
    return Object.freeze({id:level.id,blueprint});
  });
  return Object.freeze({schemaVersion:CAMPAIGN_SCHEMA_VERSION,title:raw.title,levels:Object.freeze(levels)});
}

export function campaignExample() {
  const level=(id,title,seed,rounds,startEnergy,maxEnergy,obstacleRate)=>({
    id,blueprint:{schemaVersion:1,id,title,family:'route-choice',seed,
      rules:{rounds,startEnergy,maxEnergy,target:rounds,obstacleRate}}
  });
  return validateCampaign({schemaVersion:1,title:'岔路信使 · 三段航线',levels:[
    level('signal-yard','信号场',27011,4,6,8,34),
    level('quarry-pass','采石场关口',27022,6,8,10,50),
    level('ridge-finale','岭上终站',27033,8,12,14,64),
  ]});
}

function campaignLevelState(campaign,index,overrideSeed) {
  const chosen=campaign.levels[index].blueprint;
  return initial(chosen,overrideSeed??chosen.seed);
}
function zeroCampaignSave() {
  return {version:1,balance:0,attempts:0,clears:0,shield:false,boost:false};
}

/** Local convenience only. A browser save is never a signed proof of play or clearance. */
export function parseCampaignSave(raw,levelCount=6) {
  try {
    exactKeys(raw,['version','balance','attempts','clears','shield','boost'],'campaign-save');
    const {version,balance,attempts,clears,shield,boost}=raw;
    if(version!==1||!Number.isSafeInteger(balance)||balance<0||balance>CAMPAIGN_MAX_BALANCE
      ||!Number.isSafeInteger(attempts)||attempts<0||attempts>=Number.MAX_SAFE_INTEGER
      ||!Number.isSafeInteger(clears)||clears<0||clears>attempts||typeof shield!=='boolean'||typeof boost!=='boolean'
      ||(shield||boost)&&clears===0
      || balance+(Number(shield)+Number(boost))*CAMPAIGN_UPGRADE_COST>
         (attempts*(levelCount-1)+clears)*CAMPAIGN_CLEAR_REWARD) return zeroCampaignSave();
    return {version,balance,attempts,clears,shield,boost};
  } catch {return zeroCampaignSave();}
}

export function createCampaignState(campaign,overrideSeed=null,rawSave=null) {
  const save=parseCampaignSave(rawSave,campaign.levels.length);
  return {...campaignReadyLevel(campaign,{overrideSeed,save},0),run:save.attempts+1,
    wins:0,earned:0,spent:0};
}

function campaignReadyLevel(campaign,state,index) {
  return {...state,index,status:'ready',levelState:campaignLevelState(campaign,index,state.overrideSeed),
    shield:state.save.shield?'ready':'locked',boost:state.save.boost?'ready':'locked',
    priorCrateMove:null,bonusEvent:null};
}
function campaignActionableBoost(blueprint,state) {
  if(state.boost!=='ready')return false;
  const current=state.levelState;
  if(blueprint.family==='route-choice')return current.energy<blueprint.rules.maxEnergy;
  if(blueprint.family==='dodge-collect')return current.lives<blueprint.rules.lives;
  if(blueprint.family==='crate-push')return state.priorCrateMove!==null;
  return current.memoryStage==='recall';
}

export function campaignLegalActions(campaign,state) {
  if(state.status==='ready')return ['start'];
  if(state.status==='between')return ['advance'];
  if(state.status==='complete'||state.status==='failed'){
    const upgradeActions=campaignUpgradeNames.filter(name=>state.save.clears>=1&&!state.save[name]
      &&state.save.balance>=CAMPAIGN_UPGRADE_COST).map(name=>'buy-'+name);
    return ['replay',...upgradeActions];
  }
  const blueprint=campaign.levels[state.index].blueprint;
  return [...legalBlueprintActions(blueprint,state.levelState),
    ...(state.shield==='ready'?['use-shield']:[]),...(campaignActionableBoost(blueprint,state)?['use-boost']:[])];
}

/** Exact gameplay transition shared by the browser and evidence replay. */
export function stepCampaign(campaign,state,action) {
  if(!campaignLegalActions(campaign,state).includes(action))campaignInputError('Action is unavailable at this campaign stage.');
  if(action==='start')return {...state,status:'playing',bonusEvent:null};
  if(action==='advance')return campaignReadyLevel(campaign,state,state.index+1);
  if(action==='replay')return {...campaignReadyLevel(campaign,state,0),run:state.run+1,wins:0,earned:0,spent:0};
  if(action==='buy-shield'||action==='buy-boost'){
    const name=action.slice(4);
    return {...state,save:{...state.save,[name]:true,balance:state.save.balance-CAMPAIGN_UPGRADE_COST},
      spent:state.spent+CAMPAIGN_UPGRADE_COST,bonusEvent:action};
  }
  if(action==='use-shield')return {...state,shield:'armed',bonusEvent:'shield-armed'};
  const blueprint=campaign.levels[state.index].blueprint,old=state.levelState;
  if(action==='use-boost'){
    let next;
    if(blueprint.family==='route-choice')next={...old,energy:Math.min(blueprint.rules.maxEnergy,old.energy+4)};
    else if(blueprint.family==='dodge-collect')next={...old,lives:Math.min(blueprint.rules.lives,old.lives+1)};
    else if(blueprint.family==='crate-push'){
      const restored={...old,...state.priorCrateMove};
      next={...restored,offer:crateOffer(restored),docked:crateCount(restored),score:crateScore(restored)};
    } else next={...old,offer:{...old.offer,hint:memorySequence(blueprint,old.seed,old.round)[old.cursor]}};
    return {...state,levelState:next,boost:'spent',priorCrateMove:null,bonusEvent:'boost-used'};
  }

  const unprotected=applyInput(blueprint,old,action);
  const shielded=state.shield==='armed'&&['blocked','collision','crate-blocked','memory-miss'].includes(unprotected.outcome);
  const levelState=shielded?applyInput(blueprint,old,action,true):unprotected;
  const priorCrateMove=blueprint.family==='crate-push'&&old.player!==levelState.player
    ?{player:old.player,crates:old.crates}:state.priorCrateMove;
  const next={...state,levelState,shield:shielded?'spent':state.shield,priorCrateMove,bonusEvent:shielded?'shield-used':null};
  if(!levelState.completed)return next;

  const won=levelState.won,cleared=won&&state.index===campaign.levels.length-1;
  const status=cleared?'complete':won?'between':'failed';
  const added=won?Math.min(CAMPAIGN_CLEAR_REWARD,CAMPAIGN_MAX_BALANCE-state.save.balance):0;
  // Terminal settlement persists earlier wins too, but a mid-run reload restores the last settled save.
  return {...next,status,earned:state.earned+added,wins:state.wins+Number(won),save:{...state.save,
    balance:state.save.balance+added,attempts:state.save.attempts+Number(status!=='between'),
    clears:state.save.clears+Number(cleared)}};
}

/** Audit from a clean save; no browser state, current date or ad network can influence replay. */
export function simulateCampaign(raw,options={}) {
  const campaign=validateCampaign(raw);
  if(!options||typeof options!=='object'||Array.isArray(options)
      ||Reflect.ownKeys(options).some(key=>!['inputs','seed'].includes(key)))campaignInputError('Unknown campaign replay option.');
  const seed=options.seed===undefined?null:checkSeed(options.seed);
  const inputs=options.inputs===undefined?[]:options.inputs;
  if(!Array.isArray(inputs)||inputs.length>1300)campaignInputError('Campaign inputs exceed replay limits.');
  let state=createCampaignState(campaign,seed);
  const history=[];
  for(const action of inputs){
    const row={action,levelId:campaign.levels[state.index].id,turn:state.levelState.turn};
    state=stepCampaign(campaign,state,action);
    history.push({...row,outcome:state.levelState.outcome??null,status:state.status,wins:state.wins,
      balance:state.save.balance,run:state.run,shield:state.shield,boost:state.boost});
  }
  return {...state,levelId:campaign.levels[state.index].id,history};
}
