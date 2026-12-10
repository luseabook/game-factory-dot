import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { Script } from 'node:vm';
import {
  BlueprintError, blueprintActions, blueprintExamples, compileBlueprint, deriveBlueprintProbe, legalBlueprintActions, simulateBlueprint,
  validateBlueprint, verifyArtifact,
} from './index.mjs';

const dodge=blueprintExamples['dodge-collect'], route=blueprintExamples['route-choice'];
const crate=blueprintExamples['crate-push'], memory=blueprintExamples['sequence-memory'];
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const env={signingKey:privateKey}, verifier={verificationKey:publicKey};

function expectBlueprint(fn,code) {
  assert.throws(fn,error=>error instanceof BlueprintError&&error.code===code);
}

test('schema requires bounds and exact keys, never evaluates program-like data', () => {
  assert.equal(validateBlueprint(dodge).family,'dodge-collect');
  assert.equal(validateBlueprint(route).rules.maxEnergy,10);
  assert.ok(Object.isFrozen(validateBlueprint(dodge).rules));
  expectBlueprint(()=>validateBlueprint({...dodge,code:'run me'}),'UNKNOWN_BLUEPRINT_FIELD');
  expectBlueprint(()=>validateBlueprint({...route,rules:{...route.rules,touchHook:'run me'}}),'UNKNOWN_BLUEPRINT_FIELD');
  expectBlueprint(()=>validateBlueprint({...dodge,title:'<script>alert(1)</script>'}),'INVALID_BLUEPRINT_TITLE');
  expectBlueprint(()=>validateBlueprint({...dodge,id:'../payload'}),'INVALID_BLUEPRINT_ID');
  expectBlueprint(()=>validateBlueprint({...dodge,seed:2**32}),'INVALID_BLUEPRINT_RANGE');
  expectBlueprint(()=>validateBlueprint({...dodge,rules:{...dodge.rules,lanes:2}}),'INVALID_BLUEPRINT_RANGE');
  expectBlueprint(()=>validateBlueprint({...route,rules:{...route.rules,maxEnergy:route.rules.startEnergy-1}}),'INVALID_BLUEPRINT_RANGE');
  expectBlueprint(()=>validateBlueprint({...route,family:'other'}),'UNKNOWN_BLUEPRINT_FAMILY');
  let consumed=false;
  const obj={...dodge};
  Object.defineProperty(obj,'title',{enumerable:true,get(){consumed=true;return '调用';}});
  expectBlueprint(()=>validateBlueprint(obj),'INVALID_BLUEPRINT');
  assert.equal(consumed,false);
});

test('dodge movement chooses between health and collection; reproducible and bounded', () => {
  const initial=simulateBlueprint(dodge);
  assert.notEqual(initial.offer.collect,initial.offer.hazard);
  const alternatives=blueprintActions[dodge.family].map(action=>simulateBlueprint(dodge,{inputs:[action]}));
  assert.ok(alternatives.some(x=>x.outcome==='collected'));
  assert.ok(alternatives.some(x=>x.outcome==='collision'));
  const pick=alternatives.find(x=>x.outcome==='collected');
  const hit=alternatives.find(x=>x.outcome==='collision');
  assert.equal(pick.collected,1);
  assert.equal(hit.lives,dodge.rules.lives-1);
  assert.deepEqual(simulateBlueprint(dodge,{inputs:[pick.action]}),pick);
  assert.ok(new Set(Array.from({length:18},(_,seed)=>simulateBlueprint(dodge,{seed}).offer.hazard)).size>1);
  expectBlueprint(()=>simulateBlueprint(dodge,{inputs:['detour']}),'INVALID_GAME_INPUT');
  expectBlueprint(()=>simulateBlueprint(dodge,{inputs:Array(31).fill('left')}),'INVALID_GAME_INPUT');
  expectBlueprint(()=>simulateBlueprint(dodge,{input:'left'}),'INVALID_PLAY_REQUEST');
});

test('route reversal: direct saves power on clear route, detour works under obstacle', () => {
  const clearDirect=simulateBlueprint(route,{inputs:['direct']});
  const clearDetour=simulateBlueprint(route,{inputs:['detour']});
  assert.equal(clearDirect.delivered,clearDetour.delivered);
  assert.ok(clearDirect.energy>clearDetour.energy);
  assert.equal(clearDirect.offer.blocked,true);
  const wallDirect=simulateBlueprint(route,{inputs:['direct','direct']});
  const wallDetour=simulateBlueprint(route,{inputs:['direct','detour']});
  assert.equal(wallDirect.outcome,'blocked');
  assert.equal(wallDetour.outcome,'delivered');
  assert.ok(wallDetour.score>wallDirect.score);
  assert.deepEqual(simulateBlueprint(route,{inputs:['direct','detour']}),wallDetour);
  expectBlueprint(()=>simulateBlueprint(route,{inputs:['stay']}),'INVALID_GAME_INPUT');
});

test('crate grid movement enforces wall geometry and pushes boxes into individual bays', () => {
  const initial=simulateBlueprint(crate);
  assert.equal(initial.docked,0);
  assert.ok(initial.offer.left&&!initial.offer.left.push);
  const first=simulateBlueprint(crate,{inputs:['left','left']});
  assert.equal(first.outcome,'crate-docked');
  assert.equal(first.docked,1);
  assert.notDeepEqual(first.crates,initial.crates);
  const wall=simulateBlueprint(crate,{inputs:['left','left','left']});
  assert.equal(wall.outcome,'crate-blocked');
  assert.equal(wall.player,first.player);
  const won=simulateBlueprint(crate,{inputs:['left','left','right','right','right','right']});
  assert.equal(won.won,true);
  assert.equal(won.completed,true);
  assert.equal(won.docked,initial.goals.length);
  const invalid={...crate,rules:{...crate.rules,grid:crate.rules.grid.map(row=>row.replaceAll('G','.'))}};
  expectBlueprint(()=>validateBlueprint(invalid),'INVALID_BLUEPRINT_LEVEL');
});

test('sequence preview is visible, then hidden; only correct recall advances state', () => {
  const first=simulateBlueprint(memory), available=legalBlueprintActions(memory,first);
  assert.equal(first.memoryStage,'preview');assert.deepEqual(available,['begin']);
  expectBlueprint(()=>simulateBlueprint(memory,{inputs:['amber']}),'INVALID_GAME_INPUT');
  const expected=first.offer.sequence[0], wrong=['amber','jade','azure','violet'].find(x=>x!==expected);
  const recall=simulateBlueprint(memory,{inputs:['begin']});
  assert.equal(recall.memoryStage,'recall');assert.equal(recall.offer.sequence,undefined);
  const miss=simulateBlueprint(memory,{inputs:['begin',wrong]});
  assert.equal(miss.mistakesLeft,memory.rules.maxMistakes-1);assert.equal(miss.cursor,0);
  const hit=simulateBlueprint(memory,{inputs:['begin',expected]});
  assert.equal(hit.cursor,1);assert.equal(hit.remembered,1);
  const next=simulateBlueprint(memory,{inputs:['begin',...first.offer.sequence]});
  assert.equal(next.memoryStage,'preview');assert.equal(next.offer.sequence.length,first.offer.sequence.length+1);
});

test('all named family examples have genuine contextual A/B probe disagreement', () => {
  for(const bp of Object.values(blueprintExamples)){
    const proof=deriveBlueprintProbe(bp,'a'.repeat(64));
    assert.equal(proof.artifactSha256,'a'.repeat(64));
    assert.equal(new Set(proof.scenarios.map(c=>c.expected)).size,2);
    for(const c of proof.scenarios) {
      assert.equal(c.adaptive.choice,c.expected);
      assert.ok(c.adaptive.progress>c.fixed.find(f=>f.choice!==c.expected).progress);
    }
  }
});

test('fully played replays return terminal result, not readiness or acceptance', () => {
  for (const blueprint of [dodge,route]) {
    const actions=[];
    let next=simulateBlueprint(blueprint);
    while (!next.completed) {
      const guesses=blueprintActions[blueprint.family].map(action=>simulateBlueprint(blueprint,{inputs:[...actions,action]}));
      next=guesses.sort((a,b)=>b.score-a.score)[0];
      actions.push(next.action);
    }
    assert.equal(next.stage,'finished');
    assert.equal(next.history.length,actions.length);
    assert.equal(next.won,true);
  }
  const short={...dodge,rules:{...dodge.rules,lives:1}};
  const hit=blueprintActions[short.family].find(action=>simulateBlueprint(short,{inputs:[action]}).completed);
  expectBlueprint(()=>simulateBlueprint(short,{inputs:[hit,hit]}),'GAME_ALREADY_COMPLETE');
});

test('compiler requires Ed25519 and emits deterministic self-contained artifact bytes', () => {
  expectBlueprint(()=>compileBlueprint(dodge),'BLUEPRINT_SIGNER_REQUIRED');
  expectBlueprint(()=>compileBlueprint(route,{signingKey:generateKeyPairSync('ed448').privateKey}),'BLUEPRINT_SIGNER_REQUIRED');
  for (const blueprint of Object.values(blueprintExamples)) {
    const first=compileBlueprint(blueprint,env), again=compileBlueprint(blueprint,env);
    assert.deepEqual(first,again);
    assert.equal(first.manifest.family,blueprint.family);
    assert.deepEqual(first.manifest.files.map(x=>x.path),['game.js','index.html','style.css']);
    assert.equal(verifyArtifact(first,verifier),true);
    assert.doesNotThrow(()=>new Script(first.files['game.js'].toString('utf8')));
    assert.doesNotMatch(first.files['index.html'].toString('utf8'),/https?:\/\//);
  }
  assert.notEqual(compileBlueprint(dodge,env).manifest.buildSha256,compileBlueprint(route,env).manifest.buildSha256);
  assert.notEqual(compileBlueprint({...route,seed:42},env).manifest.buildSha256,compileBlueprint(route,env).manifest.buildSha256);
});

test('artifact verification rejects modified file bytes, unsigned metadata and substituted key', () => {
  const a=compileBlueprint(route,env), other=generateKeyPairSync('ed25519');
  assert.equal(verifyArtifact(a,{verificationKey:other.publicKey}),false);
  assert.equal(verifyArtifact({...a,manifest:{...a.manifest,seed:9}},verifier),false);
  assert.equal(verifyArtifact({...a,files:{...a.files,'game.js':Buffer.from('modified')}},verifier),false);
  assert.equal(verifyArtifact({...a,files:{...a.files,'surprise.js':Buffer.from('new')}},verifier),false);
  assert.equal(verifyArtifact({...a,signature:{...a.signature,value:'A'.repeat(86)}},verifier),false);
});
