// Optional real-browser acceptance; the application packages require no browser dependency.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fixture,owner} from './fixture.mjs';
import {resolveAssembly} from './index.mjs';

const require=createRequire(import.meta.url);
const env=fixture();
let browser, server;
try{
  const {assembly}=env.run(owner,'build',env.build);
  const verified=resolveAssembly(env.ctx(),{projectId:env.query.projectId,versionId:env.query.versionId});
  assert.ok(verified);
  const files=verified.files;
  server=createServer((req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';
    const b=Object.hasOwn(files,path)?files[path]:null;
    if(!b){res.writeHead(path==='favicon.ico'?204:404);res.end();return;}
    res.writeHead(200,{'Content-Type':path.endsWith('.png')?'image/png':path.endsWith('.html')?'text/html; charset=utf-8':
      path.endsWith('.css')?'text/css':path.endsWith('.js')?'text/javascript; charset=utf-8':'application/json'});
    res.end(b);
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
  const {chromium}=require('playwright');
  browser=await chromium.launch({
    headless:true,
    ...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{}),
  });
  const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
  const pictures=new Set(),errors=[];
  page.on('response',r=>{if(r.ok()&&r.url().includes('/media/'))pictures.add(new URL(r.url()).pathname.slice(1));});
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    globalThis.realArtworkDraws=new Set();
    const original=CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage=function(img,...params){
      const result=original.call(this,img,...params);
      if(img?.src){const path=new URL(img.src).pathname.slice(1);if(path.startsWith('media/'))globalThis.realArtworkDraws.add(path);}
      return result;
    };
  });
  await page.goto('http://127.0.0.1:'+server.address().port+'/',{waitUntil:'load'});
  assert.ok(await page.locator('.gf-art-cover img').evaluate(el=>el.complete&&el.naturalWidth>0));
  assert.match(await page.locator('.machine').evaluate(el=>getComputedStyle(el,'::before').borderImageSource),/media\/[a-f0-9]{64}\.png/u);
  await page.getByTestId('blueprint-start').tap();
  const result=page.getByTestId('blueprint-result');
  let turns=0;
  while(!await result.isVisible()&&turns<12){
    const description=await page.locator('#round-description').textContent();
    await page.getByTestId(description.includes('直路有隔断')?'action-detour':'action-direct').tap();
    turns++;
  }
  assert.ok(await result.isVisible(),'real assembled game reached a rule-driven outcome');
  const painted=await page.evaluate(()=>[...globalThis.realArtworkDraws]);
  for(const row of assembly.manifest.coverage){
    assert.ok(pictures.has(row.path),'browser fetched '+row.slot);
    if(row.slot!=='cover'&&row.slot!=='panel')assert.ok(painted.includes(row.path),'game painted '+row.slot);
  }
  assert.deepEqual(errors,[]);
  const shots=process.env.FACTORY_SCREENSHOTS;
  if(shots){await mkdir(shots,{recursive:true});await page.screenshot({path:resolve(shots,'assembly-played.png'),fullPage:true});}
  console.log(JSON.stringify({status:'ASSEMBLED_H5_PLAYED',browser:browser.version(),
    buildSha256:assembly.buildSha256,packageSha256:assembly.packageSha256,fetchedArt:pictures.size,
    paintedArt:painted.length,turns,result:await result.getAttribute('data-won')}));
}finally{
  await browser?.close();
  if(server)await new Promise(ok=>server.close(ok));
  env.db.close();
}
