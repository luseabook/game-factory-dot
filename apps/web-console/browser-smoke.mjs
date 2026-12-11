import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startFactory } from '../../tests/helpers/harness.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
let factory,browser;
const errors=[];
const shot=async(page,name,fullPage=true)=>{
  if(!process.env.FACTORY_SCREENSHOTS)return;
  const folder=resolve(process.env.FACTORY_SCREENSHOTS);
  await mkdir(folder,{recursive:true});
  await page.screenshot({path:resolve(folder,name+'.png'),fullPage});
};

try {
  factory=await startFactory();
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const context=await browser.newContext({viewport:{width:1440,height:900},hasTouch:true});
  context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  const page=await context.newPage();
  page.setDefaultTimeout(6000);
  const action=name=>page.locator(`#drawer [data-project-action="${name}"]`);
  await page.goto(factory.origin);
  await page.locator('#connection[data-kind="ready"]').waitFor();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  assert.equal(await page.getByRole('heading',{name:'内部制片台',level:1}).count(),1);
  await page.locator('.paste summary').click();
  await page.locator('#json-input').fill('{暂未完成');
  await page.locator('#parse').click();
  await page.locator('#intake-message[data-kind="error"]').waitFor();
  assert.equal(await page.locator('#json-input').inputValue(),'{暂未完成');
  assert.equal(await page.locator('#notice').isVisible(),false,'input feedback remains local');
  await page.locator('.paste summary').click();
  await page.locator('#demo').click();
  await page.locator('#draft-count').getByText('10 / 10',{exact:true}).waitFor();
  await page.locator('#submit-batch').click();
  await page.locator('#projects [data-project]').click();
  await action('build').click();
  await action('probe').click();
  await page.locator('#drawer').getByText('对照通过',{exact:true}).waitFor();
  assert.equal(await action('continue').count(),0,'no continue before real web play');
  await action('play').click();
  const link=page.getByRole('link',{name:'打开可玩构建'});
  await link.waitFor();
  assert.equal(new URL(await link.getAttribute('href')).origin,factory.expectedPreviewOrigin);
  assert.notEqual(factory.origin,factory.expectedPreviewOrigin);
  const opened=context.waitForEvent('page');
  await link.click();
  const play=await opened;
  play.setDefaultTimeout(7000);
  await play.getByTestId('game-start').tap();
  await play.getByTestId('action-direct').tap();
  await play.locator('[data-testid="game-result"][data-won="true"]').waitFor();
  await play.locator('[data-testid="evidence-status"][data-state="accepted"]').waitFor();
  await shot(play,'factory-ui-real-play');
  await play.close();

  await page.locator('#close-drawer').click();
  await page.locator('#refresh').click();
  await page.locator('#projects [data-project]').click();
  await action('continue').click();
  assert.equal(await page.locator('#reason').evaluate(el=>el===document.activeElement),true);
  await page.locator('#reason').press('Escape');
  await page.locator('#confirmation').waitFor({state:'hidden'});
  assert.equal(await action('continue').evaluate(el=>el===document.activeElement),true,'cancel returns keyboard focus to the action');
  await action('continue').press('Enter');
  await page.locator('#reason').fill('从工作台打开同一构建，完成真实浏览器对局并核对回执。');
  await page.locator('#confirm-decision').click();
  await page.locator('#confirmation').waitFor({state:'hidden'});
  await page.locator('#drawer').getByText('同意继续原型',{exact:true}).waitFor();
  await shot(page,'factory-ui-evidence');
  await page.locator('#close-drawer').press('Escape');
  await page.locator('#drawer').waitFor({state:'hidden'});
  assert.equal(await page.locator('#projects [data-project]').evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.locator('#events .timeline li:first-child strong').textContent(),'人工裁决已登记');
  await page.evaluate(()=>window.scrollTo(0,0));
  await shot(page,'factory-ui-console');

  const viewports=[[320,740],[390,844],[768,1024],[1280,900],[1440,900],[1920,1080]];
  await page.emulateMedia({reducedMotion:'reduce'});
  for(const [width,height] of viewports) {
    await page.setViewportSize({width,height});
    for(const theme of ['light','dark']) {
      if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme').click();
      const checks=await page.evaluate(()=>{
        const body=getComputedStyle(document.body),button=getComputedStyle(document.querySelector('[data-jump]'));
        const muted=getComputedStyle(document.querySelector('.page-intro p'));
        const refresh=getComputedStyle(document.querySelector('#refresh'));
        const lumen=color=>color.match(/[\d.]+/g).slice(0,3).map(x=>Number(x)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
          .reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
        const ratio=(a,b)=>{const l=[lumen(a),lumen(b)].sort((x,y)=>x-y);return (l[1]+.05)/(l[0]+.05);};
        const area=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return [r.width,r.height];};
        return {scroll:document.documentElement.scrollWidth,visible:document.documentElement.clientWidth,
          contrast:[ratio(body.color,body.backgroundColor),ratio(muted.color,body.backgroundColor),ratio(button.color,button.backgroundColor)],
          boundary:ratio(refresh.borderTopColor,body.backgroundColor),
          targets:['#refresh','#theme','[data-jump]','#demo','#submit-batch','#projects [data-project]'].map(area)};
      });
      assert.ok(checks.scroll<=checks.visible+1,`unexpected horizontal overflow at ${width}×${height} ${theme}`);
      assert.ok(checks.contrast.every(ratio=>ratio>=4.5),`text contrast ${checks.contrast} at ${theme}`);
      assert.ok(checks.boundary>=3,`interactive boundary contrast ${checks.boundary} at ${theme}`);
      assert.ok(checks.targets.every(size=>size.every(side=>side>=44)),`undersized target at ${width} ${theme}`);
      if(width===390){await page.evaluate(()=>window.scrollTo(0,0));await shot(page,`factory-ui-mobile-${theme}`,false);}
      if(width===1440){await page.evaluate(()=>window.scrollTo(0,0));await shot(page,`factory-ui-desktop-${theme}`,false);}
    }
  }
  await page.setViewportSize({width:390,height:844});
  const mobileMenu=page.locator('#workspace-menu');
  await mobileMenu.locator('summary').press('Enter');
  assert.equal(await mobileMenu.evaluate(el=>el.open),true);
  await mobileMenu.getByRole('link',{name:'提案与立项'}).press('Enter');
  assert.equal(await mobileMenu.evaluate(el=>el.open),false);
  const keyboard=await page.locator('#intake-title').evaluate(el=>({active:el===document.activeElement,outline:getComputedStyle(el).outlineStyle}));
  assert.deepEqual(keyboard,{active:true,outline:'solid'});
  assert.deepEqual(errors,[]);
  const state=(await factory.get('/api/state')).json;
  assert.equal(state.projects.length,1);
  const [p]=state.projects;
  assert.equal(p.state,'APPROVED_PROTOTYPE');
  assert.equal(p.playCount,1);
  assert.equal(p.decision.buildSha256,p.build.sha256);
  await page.locator('#events .timeline li:first-child details summary').click();
  assert.ok((await page.locator('#events .timeline li:first-child details dl').textContent()).includes(p.build.sha256),
    'structured receipt retains the complete digest');
  console.log(JSON.stringify({status:'CONSOLE_FULL_FLOW_PASSED',build:p.build.sha256,playCount:p.playCount,viewports:viewports.length,themes:2,
    keyboard:true,touchTargets:true,contrast:true,browser:browser.version()}));
} finally {
  await browser?.close();
  await factory?.stop();
}
