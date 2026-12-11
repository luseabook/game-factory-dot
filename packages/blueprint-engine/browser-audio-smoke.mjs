/** Local real-browser WebAudio signal check against generated signed H5. */
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {blueprintExamples,compileBlueprint,legalBlueprintActions,simulateBlueprint,verifyArtifact} from './index.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const samples=Object.values(blueprintExamples).map(blueprint=>({blueprint,artifact:compileBlueprint(blueprint,{signingKey:privateKey})}));
const server=createServer((req,res)=>{
  const [,id,path]=new URL(req.url,'http://localhost').pathname.split('/');
  const item=samples.find(x=>x.blueprint.id===id);
  const file=item?.artifact.manifest.files.find(x=>x.path===path);
  if(!file){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':file.mediaType+'; charset=utf-8'});res.end(item.artifact.files[path]);
});
const scope=async(page,testId)=>{
  await page.evaluate(()=>window.signalProbe.begin());
  await page.getByTestId(testId).tap();
  await page.waitForTimeout(450);
  return page.evaluate(()=>window.signalProbe.end());
};
let browser;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({headless:true,...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{})});
  for(const {blueprint,artifact} of samples) {
    assert.ok(verifyArtifact(artifact,{verificationKey:publicKey}));
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    await page.addInitScript(()=>{
      let count=0;
      const Native=window.AudioContext, nativeConnect=AudioNode.prototype.connect;
      window.AudioContext=class extends Native {constructor(...args){super(...args);count++;}};
      const meters=new Map();
      // Insert an analyser before the original destination; do not alter graph or notes.
      AudioNode.prototype.connect=function(target,...args) {
        if(!(target instanceof AudioDestinationNode))return nativeConnect.call(this,target,...args);
        if(!meters.has(target.context)){
          const analyser=target.context.createAnalyser();analyser.fftSize=1024;
          nativeConnect.call(analyser,target);
          meters.set(target.context,{analyser,bin:new Float32Array(analyser.fftSize)});
        }
        return nativeConnect.call(this,meters.get(target.context).analyser,...args);
      };
      let peak=0,active=0,samples=0,interval;
      function read() {
        let volume=0;
        for(const {analyser,bin} of meters.values()){
          analyser.getFloatTimeDomainData(bin);
          volume=Math.max(volume,Math.sqrt(bin.reduce((sum,x)=>sum+x*x,0)/bin.length));
        }
        peak=Math.max(peak,volume);active+=Number(volume>.001);samples++;
      }
      window.signalProbe={contexts:()=>count,begin(){clearInterval(interval);peak=active=samples=0;interval=setInterval(read,10);},
        end(){clearInterval(interval);return {peak,active,samples};}};
    });
    await page.goto('http://127.0.0.1:'+server.address().port+'/'+blueprint.id+'/index.html');
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>window.signalProbe.contexts()),0,'no context before gesture');
    const audible=await scope(page,'blueprint-start');
    assert.ok(audible.peak>.001&&audible.active>1,blueprint.family+': no actual start audio signal');
    assert.equal(await page.getByTestId('blueprint-sound-state').getAttribute('data-state'),'running');
    const state=simulateBlueprint(blueprint);
    const firstAction=blueprint.family==='route-choice'?'direct':blueprint.family==='crate-push'?'left':
      blueprint.family==='sequence-memory'?'begin':legalBlueprintActions(blueprint,state).find(a=>
        simulateBlueprint(blueprint,{inputs:[a]}).outcome==='collected');
    const first=await scope(page,'action-'+firstAction);
    assert.ok(first.peak>.001&&first.active>1,blueprint.family+': no actual action audio signal');
    if(blueprint.family==='route-choice'){
      const fail=await scope(page,'action-direct');
      assert.ok(fail.peak>.001&&fail.active>1,'blocked outcome has no deliberate failure audio');
    }
    await page.getByTestId('blueprint-sound').tap();
    assert.equal(await page.getByTestId('blueprint-sound').getAttribute('aria-pressed'),'false');
    const subsequent=blueprint.family==='sequence-memory'?state.offer.sequence[0]:firstAction;
    const mute=await scope(page,'action-'+subsequent);
    assert.ok(mute.peak<.001&&mute.active===0,blueprint.family+': mute did not prevent audio');
    console.log(JSON.stringify({family:blueprint.family,result:'DIGITAL_AUDIO_AND_MUTE_PASS',buildSha256:artifact.manifest.buildSha256,
      contexts:await page.evaluate(()=>window.signalProbe.contexts()),startRms:audible.peak,actionRms:first.peak,mutedRms:mute.peak}));
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
