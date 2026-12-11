import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {blueprintExamples,campaignExample,compileCampaign,parseCampaignSave,simulateBlueprint,simulateCampaign,validateCampaign,verifyArtifact} from './index.mjs';

const fixture=campaignExample(), clone=()=>JSON.parse(JSON.stringify(fixture));
const first=['start','direct','detour','direct','detour'];
const second=['advance','start','direct','detour','detour','direct','detour','direct'];
const third=['advance','start','direct','detour','direct','detour','direct','detour','detour','detour'];
const normal=[...first,...second,...third];

test('campaign source is bounded plain data: 3–6 unique levels of one family',()=>{
  assert.deepEqual(validateCampaign(clone()),fixture);
  assert.ok(Object.isFrozen(fixture.levels)&&Object.isFrozen(fixture.levels[1].blueprint));
  const testInvalid=(mutate,code)=>{const raw=clone();mutate(raw);assert.throws(()=>validateCampaign(raw),{code});};
  testInvalid(raw=>raw.levels.pop(),'INVALID_CAMPAIGN_LEVELS');
  testInvalid(raw=>raw.levels.push(...raw.levels,...raw.levels),'INVALID_CAMPAIGN_LEVELS');
  testInvalid(raw=>raw.levels[1].id=raw.levels[0].id,'INVALID_CAMPAIGN_LEVEL_ID');
  testInvalid(raw=>raw.levels[0].blueprint=blueprintExamples['dodge-collect'],'CAMPAIGN_FAMILY_MISMATCH');
  testInvalid(raw=>raw.levels[1].blueprint.rules=raw.levels[0].blueprint.rules,'CAMPAIGN_DUPLICATE_LEVEL');
  testInvalid(raw=>raw.levels[1].url='https://example.invalid','UNKNOWN_BLUEPRINT_FIELD');
  testInvalid(raw=>raw.ads=true,'UNKNOWN_BLUEPRINT_FIELD');
  testInvalid(raw=>Object.defineProperty(raw.levels,'1',{enumerable:true,get:()=>{throw Error('should not invoke');}}),'INVALID_CAMPAIGN_LEVELS');
});

test('one signed campaign binds digest, ordered levels, and exact local game file bytes',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const product=compileCampaign(fixture,{signingKey:privateKey});
  assert.ok(verifyArtifact(product,{verificationKey:publicKey}));
  assert.deepEqual(product,compileCampaign(clone(),{signingKey:privateKey}));
  const normalized=value=>Array.isArray(value)?value.map(normalized):
    value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalized(value[key])])):value;
  const sha=value=>createHash('sha256').update(JSON.stringify(normalized(value))).digest('hex');
  assert.deepEqual(product.manifest.campaign,{schemaVersion:1,sha256:sha(fixture),adMode:'none',
    levels:fixture.levels.map(({id,blueprint})=>({id,blueprintSha256:sha(blueprint)}))});
  assert.deepEqual(Object.keys(product.files).sort(),['game.js','index.html','style.css']);
  assert.match(product.files['game.js'].toString(),/validateCampaign\(\{/);
  const metadata=structuredClone(product.manifest);
  metadata.campaign.levels.reverse();
  assert.ok(!verifyArtifact({...product,manifest:metadata},{verificationKey:publicKey}));
  assert.ok(!verifyArtifact({...product,files:{...product.files,'game.js':Buffer.concat([product.files['game.js'],Buffer.from('x')])}},{verificationKey:publicKey}));
  assert.throws(()=>compileCampaign(fixture),{code:'BLUEPRINT_SIGNER_REQUIRED'});
});

test('preconditions and fixed signed levels determine exact first-run play and settlement',()=>{
  const ready=simulateCampaign(fixture);
  assert.deepEqual(ready.save,{version:1,balance:0,attempts:0,clears:0,shield:false,boost:false});
  for(const action of ['direct','advance','replay','buy-shield','buy-boost','use-shield','use-boost']){
    assert.throws(()=>simulateCampaign(fixture,{inputs:[action]}),{code:'INVALID_CAMPAIGN_INPUT'});
  }
  const noGrowth=simulateCampaign(fixture,{inputs:['start','direct','direct','direct','detour']});
  assert.equal(noGrowth.status,'failed');
  assert.equal(noGrowth.levelState.score,304);
  assert.equal(noGrowth.save.balance,0);
  assert.throws(()=>simulateCampaign(fixture,{inputs:['start','direct','direct','direct','detour','advance']}),{code:'INVALID_CAMPAIGN_INPUT'});
  const one=simulateCampaign(fixture,{inputs:first});
  const two=simulateCampaign(fixture,{inputs:[...first,...second]});
  const complete=simulateCampaign(fixture,{inputs:normal});
  assert.deepEqual([one,two,complete].map(x=>[x.levelId,x.levelState.seed,x.levelState.score,x.save.balance]),[
    ['signal-yard',27011,402,2],['quarry-pass',27022,602,4],['ridge-finale',27033,802,6],
  ]);
  assert.equal(complete.status,'complete');
  assert.equal(complete.save.clears,1);
  assert.deepEqual(complete,simulateCampaign(fixture,{inputs:normal}));
  assert.equal(simulateCampaign(fixture,{seed:0}).levelState.seed,0);
  assert.throws(()=>simulateCampaign(fixture,{seed:2**32}),{code:'INVALID_BLUEPRINT_RANGE'});
});

test('earned currency purchases two distinct mechanisms; shield enables a winning same-seed choice',()=>{
  const earned=simulateCampaign(fixture,{inputs:normal});
  const bought=[...normal,'buy-shield','buy-boost'];
  const upgraded=simulateCampaign(fixture,{inputs:bought});
  assert.equal(earned.save.balance,6);
  assert.deepEqual(upgraded.save,{version:1,balance:0,attempts:1,clears:1,shield:true,boost:true});
  assert.equal(upgraded.spent,6);
  assert.throws(()=>simulateCampaign(fixture,{inputs:[...bought,'buy-shield']}),{code:'INVALID_CAMPAIGN_INPUT'});
  const protectedOpening=[...bought,'replay','start','direct','use-shield','direct','direct','detour'];
  const start=simulateCampaign(fixture,{inputs:protectedOpening});
  const bad=simulateBlueprint(fixture.levels[0].blueprint,{inputs:['direct','direct','direct','detour']});
  assert.equal(bad.won,false);
  assert.equal(start.levelState.won,true);
  assert.equal(start.levelState.score,404);
  assert.equal(start.shield,'spent');
  assert.equal(start.history.find(x=>x.outcome==='shielded-delivery').turn,1);
  const boostTest=[...bought,'replay','start','direct','detour'];
  const after=simulateCampaign(fixture,{inputs:[...boostTest,'use-boost']});
  assert.equal(after.levelState.energy,8);
  assert.equal(after.levelState.turn,2);
  assert.equal(after.boost,'spent');
  assert.throws(()=>simulateCampaign(fixture,{inputs:[...boostTest,'use-boost','use-boost']}),{code:'INVALID_CAMPAIGN_INPUT'});
  const end=simulateCampaign(fixture,{inputs:[...protectedOpening,...second,...third]});
  assert.equal(end.status,'complete');
  assert.deepEqual(end.save,{version:1,balance:6,attempts:2,clears:2,shield:true,boost:true});
});

test('local save restores only a bounded milestone and never applies to pure clean replays',()=>{
  const good={version:1,balance:0,attempts:1,clears:1,shield:true,boost:true};
  assert.deepEqual(parseCampaignSave(good,3),good);
  for(const bad of [null,{...good,attempts:0},{...good,balance:1},{...good,clears:0},{...good,balance:-3}]){
    assert.deepEqual(parseCampaignSave(bad,3),simulateCampaign(fixture).save);
  }
  assert.throws(()=>simulateCampaign(fixture,{save:good}),{code:'INVALID_CAMPAIGN_INPUT'});
});

test('other signed families use their own optional growth effects rather than route-specific substitutions',async()=>{
  const {createCampaignState,stepCampaign}=await import('./index.mjs');
  const save={version:1,balance:0,attempts:1,clears:1,shield:true,boost:true};
  const examples=(family,alter)=>validateCampaign({schemaVersion:1,title:'三关实践',levels:[0,1,2].map((_,id)=>({
    id:'room-'+id,blueprint:{...blueprintExamples[family],id:'game-'+id,rules:alter(blueprintExamples[family].rules,id)},
  }))});
  const arm=source=>{
    let state=createCampaignState(source,null,save);
    const apply=(...actions)=>{
      for(const action of actions)state=stepCampaign(source,state,action);
      return state;
    };
    apply('start');return apply;
  };

  const dodge=examples('dodge-collect',(rules,i)=>({...rules,turns:rules.turns+i}));
  const chooseDodge=arm(dodge);
  const dodgeHazard=dodge.levels[0].blueprint;
  const hazard=simulateBlueprint(dodgeHazard).offer.hazard;
  const dodgeAfterHit=chooseDodge(['left','stay','right'][hazard]);
  assert.equal(dodgeAfterHit.levelState.lives,2);
  assert.equal(chooseDodge('use-boost').levelState.lives,3);
  const protectedDodge=arm(dodge)('use-shield',['left','stay','right'][hazard]);
  assert.equal(protectedDodge.levelState.lives,3);
  assert.equal(protectedDodge.levelState.outcome,'shielded-collision');

  const crate=examples('crate-push',(rules,i)=>{
    if(i===0)return rules;
    const grid=[...rules.grid];grid[i]='#..#....#';return {...rules,grid};
  });
  const chooseCrate=arm(crate);
  const crateBefore=simulateBlueprint(crate.levels[0].blueprint).player;
  const crateMoved=chooseCrate('right');
  assert.equal(crateMoved.levelState.player,crateBefore+1);
  const crateRewound=chooseCrate('use-boost');
  assert.equal(crateRewound.levelState.player,crateBefore);
  assert.equal(crateRewound.levelState.turn,1);

  const memory=examples('sequence-memory',(rules,i)=>({...rules,rounds:rules.rounds+i}));
  const answer=simulateBlueprint(memory.levels[0].blueprint).offer.sequence[0];
  const incorrect=['amber','jade','azure','violet'].find(color=>color!==answer);
  const chooseMemory=arm(memory);
  assert.equal(chooseMemory('begin','use-boost').levelState.offer.hint,answer);
  const savedMistake=chooseMemory('use-shield',incorrect);
  assert.equal(savedMistake.levelState.outcome,'shielded-recall');
  assert.equal(savedMistake.levelState.mistakesLeft,2);
  assert.equal(savedMistake.levelState.turn,1);
});
