/** Local Chromium smoke over exact signed bytes. Technical evidence, not human traffic. */
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {campaignExample,compileCampaign,verifyArtifact} from './index.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const artifact=compileCampaign(campaignExample(),{signingKey:privateKey});
assert.ok(verifyArtifact(artifact,{verificationKey:publicKey}));
const requests=[];
const server=createServer((req,res)=>{
  requests.push(req.url);
  const file=artifact.manifest.files.find(x=>'/'+x.path===req.url);
  if(!file){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':file.mediaType+'; charset=utf-8'});res.end(artifact.files[file.path]);
});
const device={viewport:{width:390,height:844},isMobile:true,hasTouch:true};
const tap=(page,id)=>page.getByTestId(id).tap();
const attr=(page,id,name)=>page.getByTestId(id).getAttribute('data-'+name);
const begin=page=>tap(page,'blueprint-start');
const act=async(page,moves)=>{for(const move of moves)await tap(page,'action-'+move);};
const displayedNumbers=async page=>[await attr(page,'campaign-currency','balance'),await attr(page,'campaign-summary','wins')];
const gameResult=async page=>[await attr(page,'blueprint-result','won'),await attr(page,'blueprint-result','score')];
const paths=[['direct','detour','direct','detour'],['direct','detour','detour','direct','detour','direct'],
  ['direct','detour','direct','detour','direct','detour','detour','detour']];
let browser;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/index.html';
  browser=await chromium.launch({headless:true,...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{})});
  const baseline=await browser.newPage(device);
  await baseline.goto(url);
  const before=await displayedNumbers(baseline);
  assert.deepEqual(before,['0',null]);
  assert.ok(!(await baseline.getByTestId('campaign-use-shield').isVisible()));
  await begin(baseline);
  await act(baseline,['direct','direct','direct','detour']);
  assert.deepEqual(await gameResult(baseline),['false','304']);
  assert.equal(await attr(baseline,'campaign-summary','status'),'failed');
  await baseline.close();

  const page=await browser.newPage(device);
  const pageErrors=[],external=[];
  page.on('pageerror',err=>pageErrors.push(err.message));
  page.on('request',req=>{if(new URL(req.url()).host!==new URL(url).host)external.push(req.url());});
  await page.goto(url);
  assert.deepEqual(await displayedNumbers(page),before);
  const levelScores=[],seeds=[];
  const firstAt=performance.now();
  for(let i=0;i<paths.length;i++){
    assert.equal(await attr(page,'campaign-level','level-id'),artifact.manifest.campaign.levels[i].id);
    seeds.push(Number(await page.locator('#seed').textContent()));
    await begin(page);
    await act(page,paths[i]);
    levelScores.push(await gameResult(page));
    assert.equal(await attr(page,'campaign-currency','balance'),String((i+1)*2));
    if(i!==paths.length-1)await tap(page,'campaign-next');
  }
  assert.deepEqual(levelScores,[['true','402'],['true','602'],['true','802']]);
  assert.equal(await attr(page,'campaign-summary','status'),'complete');
  assert.deepEqual(await displayedNumbers(page),['6','3']);
  const key='game-factory-campaign:'+artifact.manifest.campaign.sha256+':default';
  const saved=()=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key);
  const savedBefore=await saved();
  assert.deepEqual(savedBefore,{version:1,balance:6,attempts:1,clears:1,shield:false,boost:false});
  await tap(page,'campaign-unlock');
  assert.deepEqual(await displayedNumbers(page),['3','3']);
  await tap(page,'campaign-unlock-boost');
  assert.deepEqual(await displayedNumbers(page),['0','3']);
  const savedAfter=await saved();
  assert.deepEqual(savedAfter,{version:1,balance:0,attempts:1,clears:1,shield:true,boost:true});
  await tap(page,'campaign-replay');
  assert.equal(await attr(page,'campaign-level','number'),'1');
  await page.reload();
  assert.equal(await attr(page,'campaign-level','number'),'1');
  assert.equal(await attr(page,'campaign-growth','unlocked'),'true');
  assert.equal(await attr(page,'campaign-growth','boost-unlocked'),'true');
  assert.equal(await page.locator('#seed').textContent(),'27011');
  await begin(page);
  await act(page,['direct']);
  await tap(page,'campaign-use-shield');
  await act(page,['direct']);
  assert.equal(await attr(page,'campaign-growth','shield'),'spent');
  assert.match(await page.locator('#round-description').textContent(),/护罩穿过隔断/);
  await act(page,['direct','detour']);
  const shielded=await gameResult(page);
  assert.deepEqual(shielded,['true','404']);
  await tap(page,'campaign-next');
  await begin(page);
  await act(page,paths[1].slice(0,2));
  const energyBefore=await page.locator('#resources').textContent();
  await tap(page,'campaign-use-boost');
  const energyAfter=await page.locator('#resources').textContent();
  assert.notEqual(energyBefore,energyAfter);
  assert.equal(await attr(page,'campaign-growth','boost'),'spent');
  await act(page,paths[1].slice(2));
  await tap(page,'campaign-next');
  await begin(page);
  await act(page,paths[2]);
  assert.equal(await attr(page,'campaign-summary','status'),'complete');
  assert.equal(await attr(page,'campaign-summary','run'),'2');
  assert.deepEqual(await displayedNumbers(page),['6','3']);
  assert.equal((await saved()).clears,2);
  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(external,[]);
  assert.ok(requests.every(path=>['/index.html','/game.js','/style.css','/favicon.ico'].includes(path)));
  console.log(JSON.stringify({result:'CHROMIUM_SIGNED_CAMPAIGN_PASS',browser:browser.version(),
    campaignSha256:artifact.manifest.campaign.sha256,buildSha256:artifact.manifest.buildSha256,
    seeds,levelScores,savedBefore,savedAfter,matchedComparison:{withoutShield:304,withShield:404},boost:{energyBefore,energyAfter},
    finishedSecondRun:true,totalMs:Math.round(performance.now()-firstAt),externalRequests:external.length}));
  await page.close();
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
