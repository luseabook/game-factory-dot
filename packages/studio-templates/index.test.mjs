import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {simulateBlueprint,verifyArtifact} from '../blueprint-engine/index.mjs';
import {buildTemplateDraft,createTemplateDraft,difficulties,getDraftFile,listTemplateOptions,listTemplates,
  renderDraftFrame,resolveDraftBlueprint,resolveStudioTemplate,STUDIO_DRAFT_FORMAT,validateTemplateSelection} from './index.mjs';
import {winningTrace} from './test-helpers.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('exact curated catalog presents plain labels and hides rules, seed and handles',()=>{
  const cards=listTemplates();
  assert.deepEqual(cards.map(t=>t.id),['route-choice','dodge-collect','sequence-memory']);
  assert.equal(resolveStudioTemplate('crate-push'),null);
  for(const item of cards){
    assert.deepEqual(Object.keys(item),['id','title','name','description','defaultTitle','defaultDifficulty','defaultTheme']);
    assert.deepEqual(resolveStudioTemplate(item.id),item);
    assert.equal(Object.isFrozen(item),true);
    assert.ok(item.description.length>10);
  }
  assert.deepEqual(listTemplateOptions().difficulties.map(x=>x.id),difficulties);
  assert.deepEqual(listTemplateOptions().themes.map(x=>x.id),['light','dark','ocean']);
});

test('only three constrained controls reach a draft; rejected inputs are not evaluated',()=>{
  const standard=createTemplateDraft('route-choice');
  assert.deepEqual(standard,{templateId:'route-choice',title:'岔路信使',difficulty:'easy',theme:'light'});
  assert.deepEqual(validateTemplateSelection(JSON.parse(JSON.stringify(standard))),standard);
  assert.ok(Object.isFrozen(standard));
  for(const config of [
    ['not-a-template',{},'UNKNOWN_STUDIO_TEMPLATE'],
    ['route-choice',{title:'<script>示例</script>'},'INVALID_STUDIO_TITLE'],
    ['route-choice',{title:'☠'},'INVALID_STUDIO_TITLE'],
    ['route-choice',{title:'甲'.repeat(41)},'INVALID_STUDIO_TITLE'],
    ['route-choice',{title:'  '},'INVALID_STUDIO_TITLE'],
    ['route-choice',{difficulty:'custom'},'INVALID_STUDIO_DIFFICULTY'],
    ['route-choice',{theme:'https://example.invalid/'},'INVALID_STUDIO_THEME'],
    ['route-choice',{seed:0},'INVALID_STUDIO_DRAFT'],
    ['route-choice',{rules:{rounds:4}},'INVALID_STUDIO_DRAFT'],
    ['route-choice',{title:undefined},'INVALID_STUDIO_TITLE'],
  ])assert.throws(()=>createTemplateDraft(config[0],config[1]),{code:config[2]});
  const getter={};
  Object.defineProperty(getter,'title',{enumerable:true,get(){throw new Error('unexpected evaluation');}});
  assert.throws(()=>createTemplateDraft('route-choice',getter),{code:'INVALID_STUDIO_DRAFT'});
  assert.throws(()=>validateTemplateSelection({...standard,source:'ignored.js'}),{code:'INVALID_STUDIO_DRAFT'});
  assert.throws(()=>validateTemplateSelection({templateId:'route-choice'}),{code:'INVALID_STUDIO_DRAFT'});
});

test('all nine combinations are reversible deterministic games with mechanically distinct difficulty',()=>{
  for(const card of listTemplates()){
    const profiles=[];
    for(const difficulty of difficulties){
      const bp=resolveDraftBlueprint(createTemplateDraft(card.id,{difficulty}));
      profiles.push(bp.rules);
      const won=winningTrace(bp);
      assert.ok(won.state.completed&&won.state.won,card.id+'/'+difficulty);
      assert.ok(won.moves.length>=4);
      assert.deepEqual(won.state,simulateBlueprint(bp,{inputs:won.moves}));
      if(card.id==='route-choice')assert.ok(won.moves.includes('direct')&&won.moves.includes('detour'));
      if(card.id==='dodge-collect')assert.ok(won.moves.includes('left')&&won.moves.includes('right'));
      if(card.id==='sequence-memory')assert.ok(new Set(won.moves).size>=3);
    }
    assert.equal(new Set(profiles.map(x=>JSON.stringify(x))).size,3);
  }
});

test('same selection produces identical draft bytes, but keeps release signatures and CSP separate',()=>{
  const paper=createTemplateDraft('route-choice',{title:'试飞一号',difficulty:'hard'});
  const ocean=createTemplateDraft('route-choice',{title:'试飞一号',difficulty:'hard',theme:'ocean'});
  const binary=buildTemplateDraft(paper),changed=buildTemplateDraft(ocean);
  assert.equal(binary.manifest.format,STUDIO_DRAFT_FORMAT);
  assert.equal(binary.manifest.mode,'local-preview');
  assert.deepEqual(binary,buildTemplateDraft(paper));
  assert.notEqual(binary.manifest.buildSha256,changed.manifest.buildSha256);
  assert.deepEqual(resolveDraftBlueprint(paper),resolveDraftBlueprint(ocean));
  assert.deepEqual(Object.keys(binary.files).sort(),['game.js','index.html','style.css']);
  assert.equal(getDraftFile(paper,'../index.html'),null);
  assert.equal(getDraftFile(paper,'constructor'),null);
  assert.equal(getDraftFile(paper,'game.js').sha256,sha(binary.files['game.js']));
  assert.equal(verifyArtifact(binary,{verificationKey:generateKeyPairSync('ed25519').publicKey}),false);
  const frame=renderDraftFrame(paper);
  const bytes=frame.bytes.toString();
  assert.equal(frame.sha256,sha(frame.bytes));
  assert.match(bytes,/私人试玩/u);
  assert.doesNotMatch(bytes,/<script[^>]*src=|<link[^>]*href=|unsafe-inline|<\/iframe>/i);
  assert.doesNotMatch(bytes,/URLSearchParams\(location\.search\).get\('seed'\)/);
  assert.match(frame.contentSecurityPolicy,/frame-ancestors 'self'/);
  for(const [node,key] of [['style','style-src'],['script','script-src']]){
    const tagged=bytes.match(new RegExp('<'+node+'>([\\s\\S]+)</'+node+'>'))[1];
    const hash=createHash('sha256').update(tagged).digest('base64');
    assert.ok(frame.contentSecurityPolicy.includes(key+" 'sha256-"+hash+"'"));
  }
  assert.match(frame.contentSecurityPolicy,/connect-src 'none'/);
  assert.equal(renderDraftFrame(paper).sha256,frame.sha256);
  assert.notEqual(renderDraftFrame(ocean).sha256,frame.sha256);
});
