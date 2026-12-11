/** Local Chromium acceptance of the actual opaque-origin, cookie-launched draft frame. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createTemplateDraft,listTemplates,renderDraftFrame,resolveDraftBlueprint} from './index.mjs';
import {winningTrace} from './test-helpers.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const tested=listTemplates().map((t,i)=>createTemplateDraft(t.id,{title:t.title+'试玩',theme:['light','dark','ocean'][i]}));
const screenshotPath=process.env.FACTORY_STUDIO_SCREENSHOTS;
const urlRoute='/studio/drafts/test/';
const requests=[];
let unauthorizedFrames=0;
const server=createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  requests.push(path);
  if(path.startsWith('/studio/open/')){
    const key=path.slice('/studio/open/'.length);
    if(!tested.some(d=>d.templateId===key)){res.writeHead(404);res.end();return;}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Set-Cookie':'studio_fixture=viewer; HttpOnly; SameSite=Strict; Path=/studio'});
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>'+
      '<body style="margin:0"><iframe sandbox="allow-scripts" title="私人试玩" '+
      'style="width:100%;height:768px;border:0" src="'+urlRoute+key+'?seed=0"></iframe></body></html>');
    return;
  }
  const found=tested.find(d=>path===urlRoute+d.templateId);
  if(found){
    if(!req.headers.cookie?.includes('studio_fixture=viewer')){
      unauthorizedFrames++;
      res.writeHead(404);res.end();return;
    }
    const frame=renderDraftFrame(found);
    res.writeHead(200,{'Content-Type':frame.mediaType,'Content-Security-Policy':frame.contentSecurityPolicy,
      'Cache-Control':'private,no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(frame.bytes);return;
  }
  res.writeHead(404);res.end();
});
let browser;
try{
  if(screenshotPath)await mkdir(screenshotPath,{recursive:true});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({headless:true,...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{})});
  for(const selection of tested){
    const page=await browser.newPage({viewport:{width:320,height:640},hasTouch:true,isMobile:true,colorScheme:'dark'});
    const errors=[],badRequests=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',req=>{if(!req.url().startsWith(origin+'/studio/'))badRequests.push(req.url());});
    const expected=winningTrace(resolveDraftBlueprint(selection));
    await page.goto(origin+'/studio/open/'+selection.templateId);
    const frame=page.frameLocator('iframe');
    assert.equal(await frame.getByRole('heading',{level:1}).textContent(),selection.title);
    assert.equal(await frame.getByText('私人试玩',{exact:true}).count(),1);
    assert.equal(await frame.locator('html').getAttribute('data-studio-theme'),selection.theme);
    assert.equal(await frame.locator('html').evaluate(()=>window.origin),'null');
    assert.equal(await page.locator('iframe').evaluate(el=>el.contentDocument),null);
    assert.equal(await frame.locator('#seed').isVisible(),false);
    assert.equal(await frame.locator('#ruleset').isVisible(),false);
    assert.equal(await frame.locator('#seed').textContent(),String(resolveDraftBlueprint(selection).seed));
    const before=await frame.getByTestId('blueprint-start').boundingBox();
    assert.ok(before.width>=44&&before.height>=44&&before.y+before.height<=640,JSON.stringify(before));
    await frame.getByTestId('blueprint-start').tap();
    for(const [i,action] of expected.moves.entries()){
      const button=frame.getByTestId('action-'+action),box=await button.boundingBox();
      assert.ok(box.width>=43.9&&box.height>=43.9,action+' touch target '+JSON.stringify(box));
      if(i===1&&screenshotPath)await page.screenshot({path:join(screenshotPath,selection.templateId+'-320.png')});
      await button.tap();
    }
    const result=frame.getByTestId('blueprint-result');
    assert.equal(await result.getAttribute('data-won'),'true');
    assert.equal(await result.getAttribute('data-score'),String(expected.state.score));
    const widths=await frame.locator('html').evaluate(node=>[node.scrollWidth,node.clientWidth]);
    assert.ok(widths[0]<=widths[1]+1,JSON.stringify(widths));
    assert.deepEqual(errors,[]);
    assert.deepEqual(badRequests,[]);
    console.log(JSON.stringify({status:'STUDIO_OPAQUE_MOBILE_PLAY_PASS',template:selection.templateId,width:320,
      browser:browser.version(),theme:selection.theme,turns:expected.moves.length,score:expected.state.score,networkAfterLaunch:0}));
    await page.close();
  }
  assert.equal(unauthorizedFrames,0,'SameSite cookie must authorize only the initial iframe navigation');
  assert.ok(requests.every(path=>path.startsWith('/studio/open/')||path.startsWith(urlRoute)||path==='/favicon.ico'),
    'draft frame must have no fetches or subresources '+JSON.stringify(requests));
}finally{
  await browser?.close();
  await new Promise(r=>server.close(r));
}
