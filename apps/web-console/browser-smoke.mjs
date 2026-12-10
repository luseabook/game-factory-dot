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
const shot=async(page,name)=>{
  if(!process.env.FACTORY_SCREENSHOTS)return;
  const folder=resolve(process.env.FACTORY_SCREENSHOTS);
  await mkdir(folder,{recursive:true});
  await page.screenshot({path:resolve(folder,name+'.png'),fullPage:true});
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

  for(const [width,height] of [[390,844],[768,1024],[1440,900],[1920,1080]]) {
    await page.setViewportSize({width,height});
    for(let theme=0;theme<2;theme++) {
      await page.locator('#theme').click();
      const [scroll,visible]=await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);
      assert.ok(scroll<=visible+1,`unexpected horizontal overflow at ${width}×${height}`);
    }
  }
  assert.deepEqual(errors,[]);
  const state=(await factory.get('/api/state')).json;
  assert.equal(state.projects.length,1);
  const [p]=state.projects;
  assert.equal(p.state,'APPROVED_PROTOTYPE');
  assert.equal(p.playCount,1);
  assert.equal(p.decision.buildSha256,p.build.sha256);
  console.log(JSON.stringify({status:'CONSOLE_FULL_FLOW_PASSED',build:p.build.sha256,playCount:p.playCount,viewports:4,themes:2,browser:browser.version()}));
} finally {
  await browser?.close();
  await factory?.stop();
}
