/** Optional local Chromium smoke. Tests real generated files, not market/users. */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { blueprintExamples,compileBlueprint,legalBlueprintActions,simulateBlueprint,verifyArtifact } from './index.mjs';

const { chromium }=createRequire(import.meta.url)('playwright');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const artifacts=Object.values(blueprintExamples).map(blueprint=>
  ({blueprint,build:compileBlueprint(blueprint,{signingKey:privateKey})}));
const server=createServer((req,res)=>{
  const [,name,path]=new URL(req.url,'http://localhost').pathname.split('/');
  const data=artifacts.find(a=>a.blueprint.id===name);
  const meta=data?.build.manifest.files.find(x=>x.path===path);
  if (!meta) {res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':meta.mediaType+'; charset=utf-8'});
  res.end(data.build.files[path]);
});
let browser;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  browser=await chromium.launch({headless:true,...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{})});
  for(const {blueprint,build} of artifacts) {
    assert.ok(verifyArtifact(build,{verificationKey:publicKey}));
    const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const seed=blueprint.seed;
    await page.goto(`http://127.0.0.1:${port}/${blueprint.id}/index.html?seed=${seed}`);
    assert.equal(await page.locator('#seed').textContent(),String(seed));
    await page.getByTestId('blueprint-start').tap();
    const traced=[];
    let state=simulateBlueprint(blueprint,{seed}),memorySequence=[];
    const crateSolution=['left','left','right','right','right','right'];
    while(!state.completed){
      let next;
      if(blueprint.family==='crate-push') next=simulateBlueprint(blueprint,{seed,inputs:[...traced,crateSolution[traced.length]]});
      else if(blueprint.family==='sequence-memory') {
        if(state.memoryStage==='preview')memorySequence=state.offer.sequence;
        const action=state.memoryStage==='preview'?'begin':memorySequence[state.cursor];
        next=simulateBlueprint(blueprint,{seed,inputs:[...traced,action]});
      } else next=legalBlueprintActions(blueprint,state).map(a=>simulateBlueprint(blueprint,{seed,inputs:[...traced,a]}))
        .sort((a,b)=>b.score-a.score)[0];
      await page.getByTestId('action-'+next.action).tap();
      traced.push(next.action); state=next;
    }
    const result=page.getByTestId('blueprint-result');
    await result.waitFor({state:'visible'});
    assert.equal(await result.getAttribute('data-won'),String(state.won));
    assert.equal(await result.getAttribute('data-score'),String(state.score));
    assert.equal(await result.getAttribute('data-turn'),String(state.turn));
    assert.deepEqual(errors,[]);
    const widths=await page.locator('body').evaluate(b=>[b.scrollWidth,b.ownerDocument.documentElement.clientWidth]);
    assert.ok(widths[0]<=widths[1]+1,'no overflow at 390px');
    console.log(JSON.stringify({family:blueprint.family,status:'PLAYWRIGHT_REPLAY_MATCH',browser:browser.version(),won:state.won,
      actions:traced,score:state.score,buildSha256:build.manifest.buildSha256}));
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
