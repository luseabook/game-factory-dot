import test from 'node:test';
import assert from 'node:assert/strict';
import {blueprintActions,blueprintExamples,simulateBlueprint} from './rules.mjs';
import {blueprintCueForOutcome,blueprintCueTones,createBlueprintAudio} from './sound.mjs';

test('every family has distinct deterministic envelopes for interaction, reward, failure, and completion',()=>{
  for(const family of Object.keys(blueprintExamples)){
    const lists=['interaction','reward','failure','complete'].map(kind=>blueprintCueTones(family,kind));
    assert.deepEqual(lists.map(x=>x.length),[1,3,3,4]);
    assert.ok(lists[1].at(-1).frequency>lists[1][0].frequency);
    assert.ok(lists[2].at(-1).frequency<lists[2][0].frequency);
    assert.ok(lists[3].at(-1).frequency>lists[1].at(-1).frequency);
    for(const list of lists)for(const tone of list) {
      assert.ok(tone.delay>=0&&tone.duration>0&&tone.volume>0&&tone.volume<0.2);
    }
    assert.deepEqual(lists[1],blueprintCueTones(family,'reward'));
  }
  assert.deepEqual(blueprintCueTones('route-choice','unsupported'),[]);
  assert.deepEqual(blueprintCueTones('toString','reward'),[]);
});

test('tones follow real reward, failure, and no-op transitions rather than every button press',()=>{
  const route=blueprintExamples['route-choice'],a=simulateBlueprint(route),b=simulateBlueprint(route,{inputs:['direct']});
  const c=simulateBlueprint(route,{inputs:['direct','direct']});
  assert.equal(blueprintCueForOutcome(a,b),'reward');
  assert.equal(blueprintCueForOutcome(b,c),'failure');
  assert.equal(blueprintCueForOutcome(c,c),null);
  const crate=blueprintExamples['crate-push'];
  const movement=simulateBlueprint(crate,{inputs:['left']});
  const docked=simulateBlueprint(crate,{inputs:['left','left']});
  const blocked=simulateBlueprint(crate,{inputs:['left','left','left']});
  assert.equal(blueprintCueForOutcome(simulateBlueprint(crate),movement),'interaction');
  assert.equal(blueprintCueForOutcome(movement,docked),'reward');
  assert.equal(blueprintCueForOutcome(docked,blocked),null);
  const memory=blueprintExamples['sequence-memory'],first=simulateBlueprint(memory),recall=simulateBlueprint(memory,{inputs:['begin']});
  const wrong=blueprintActions[memory.family].find(x=>x!=='begin'&&x!==first.offer.sequence[0]);
  assert.equal(blueprintCueForOutcome(first,recall),'interaction');
  assert.equal(blueprintCueForOutcome(recall,simulateBlueprint(memory,{inputs:['begin',wrong]})),'failure');
  const beforeWin=simulateBlueprint(crate,{inputs:['left','left','right','right','right']});
  assert.equal(blueprintCueForOutcome(beforeWin,simulateBlueprint(crate,{inputs:['left','left','right','right','right','right']})),'complete');
});

test('audio graph stays uncreated before a gesture, then emits notes and mutes immediately',async()=>{
  let contexts=0,started=0,disconnected=0;
  class Context {
    constructor(){contexts++;this.state='suspended';this.destination={};this.currentTime=4;}
    resume(){this.state='running';return Promise.resolve();}
    createOscillator(){return {frequency:{},connect(){},start(){started++;},stop(){},disconnect(){disconnected++;}};}
    createGain(){return {gain:{cancelScheduledValues(){},setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){disconnected++;}};}
  }
  const game=createBlueprintAudio('dodge-collect',{AudioContextClass:Context});
  assert.equal(game.state(),'gesture-required');
  assert.equal(game.play('reward'),false);
  assert.equal(contexts,0);
  game.setSound(false);
  assert.equal(await game.applyGesture('reward'),false);
  assert.equal(contexts,0);
  game.setSound(true);
  assert.equal(await game.applyGesture('reward'),true);
  assert.equal(game.state(),'running');
  assert.equal(contexts,1);
  assert.equal(started,3);
  game.setSound(false);
  assert.equal(disconnected,6);
  assert.equal(await game.applyGesture('failure'),false);
  assert.equal(started,3);
});

test('muting during a pending browser resume cannot schedule the pending cue',async()=>{
  let release,started=false;
  class Context {
    constructor(){this.state='suspended';}
    resume(){return new Promise(resolve=>{release=()=>{this.state='running';resolve();};});}
    createOscillator(){started=true;throw Error('muted');}
  }
  const game=createBlueprintAudio('route-choice',{AudioContextClass:Context});
  const pending=game.applyGesture('interaction');
  game.setSound(false);
  release();
  assert.equal(await pending,false);
  assert.equal(started,false);
});
