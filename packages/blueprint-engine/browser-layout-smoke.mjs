/** Local visual/a11y regression against exact generated, signed bytes. */
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {blueprintExamples,campaignExample,compileBlueprint,compileCampaign,verifyArtifact} from './index.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const artifact=(family)=>compileBlueprint(blueprintExamples[family],{signingKey:privateKey});
const artifacts=new Map([
  ['campaign',compileCampaign(campaignExample(),{signingKey:privateKey})],
  ['memory',artifact('sequence-memory')],['route',artifact('route-choice')],
  ['crate',artifact('crate-push')],['dodge',artifact('dodge-collect')],
]);
for(const build of artifacts.values())assert.ok(verifyArtifact(build,{verificationKey:publicKey}));
const server=createServer((req,res)=>{
  const [,,name,path]=new URL(req.url,'http://localhost').pathname.split('/');
  const item=artifacts.get(name);
  const meta=item?.manifest.files.find(x=>x.path===path);
  if(!meta){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':meta.mediaType+'; charset=utf-8'});res.end(item.files[path]);
});
const visualDir=process.env.FACTORY_H5_SCREENSHOTS;
const widths=[320,390,768,1280,1440],schemes=['light','dark'];
const luminance=rgb=>{
  if(rgb.length===4)rgb='#'+[...rgb.slice(1)].map(ch=>ch.repeat(2)).join('');
  const ch=rgb.match(/[a-f\d]{2}/gi).map(s=>parseInt(s,16)/255)
    .map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
  return .2126*ch[0]+.7152*ch[1]+.0722*ch[2];
};
const contrast=(fg,bg)=>{
  const vals=[luminance(fg),luminance(bg)].sort((x,y)=>y-x);
  return (vals[0]+.05)/(vals[1]+.05);
};
const surfacePairs={
  body:['ink','paper',4.5],sharedLabel:['muted','paper',4.5],status:['muted','surface',4.5],
  neutralButton:['ink','surface',4.5],primaryButton:['button-text','button',4.5],
  keyHint:['muted','surface',4.5],success:['success','surface',4.5],error:['danger','surface',4.5],
  warning:['pending','surface',4.5],inputEdge:['edge','surface',3],focus:['focus','surface',3],
};
async function noHorizontalOverflow(page,label){
  const size=await page.evaluate(()=>({
    viewport:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,
  }));
  assert.ok(size.scroll<=size.viewport+1,label+JSON.stringify(size));
}
async function targetIs44(locator,label){
  const box=await locator.boundingBox();
  assert.ok(box&&box.width>=43.9&&box.height>=43.9,label+' '+JSON.stringify(box));
}
let browser;
try{
  if(visualDir)await mkdir(visualDir,{recursive:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const target='http://127.0.0.1:'+server.address().port+'/play/';
  browser=await chromium.launch({headless:true,...(process.env.FACTORY_BROWSER_EXECUTABLE?{executablePath:process.env.FACTORY_BROWSER_EXECUTABLE}:{})});
  const paletteChecks=[];
  for(const scheme of schemes){
    for(const width of widths){
      const mobile=width<=390;
      const page=await browser.newPage({colorScheme:scheme,reducedMotion:'reduce',hasTouch:mobile,isMobile:mobile,
        viewport:{width,height:width===320?568:width===390?844:960}});
      const failures=[];
      page.on('pageerror',error=>failures.push(error.message));
      await page.goto(target+'campaign/index.html');
      const mode=scheme+' '+width;
      assert.equal(await page.getByTestId('campaign-save-state').textContent(),'新存档 · 尚未结算');
      assert.equal(await page.getByTestId('campaign-currency').getAttribute('data-balance'),'0');
      assert.equal(await page.locator('#campaign-track [aria-current=step]').count(),1);
      assert.match(await page.locator('#campaign-track [aria-current=step]').textContent(),/第 1 关/);
      assert.ok(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches));
      await noHorizontalOverflow(page,mode+' ready');
      const start=page.getByTestId('blueprint-start');
      await targetIs44(start,mode+' initial start');
      if(mobile){const box=await start.boundingBox();assert.ok(box.y+box.height<=page.viewportSize().height,mode+' start should be above the fold');}
      if(width===320){
        const names=[...new Set(Object.values(surfacePairs).flatMap(pair=>pair.slice(0,2)))];
        const values=await page.evaluate(keys=>Object.fromEntries(keys.map(k=>
          [k,getComputedStyle(document.documentElement).getPropertyValue('--'+k).trim()])),names);
        for(const [key,[fg,bg,min]] of Object.entries(surfacePairs)){
          const ratio=contrast(values[fg],values[bg]);
          assert.ok(ratio>=min,scheme+' '+key+' '+ratio+' < '+min);
          paletteChecks.push({scheme,key,ratio:Number(ratio.toFixed(2))});
        }
      }
      if(visualDir&&(width===390||width===1280))await page.screenshot({path:join(visualDir,'campaign-'+scheme+'-'+width+'.png'),fullPage:true});
      if(mobile)await start.tap();
      else{
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(()=>document.activeElement.id),'sound-toggle');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(()=>document.activeElement.id),'start');
        const focus=await start.evaluate(el=>{const style=getComputedStyle(el);return [style.outlineStyle,style.outlineWidth];});
        assert.deepEqual(focus,['solid','2px']);
        await page.keyboard.press('Enter');
      }
      const direct=page.getByTestId('action-direct'),detour=page.getByTestId('action-detour');
      await targetIs44(direct,mode+' direct');await targetIs44(detour,mode+' detour');
      assert.equal(await direct.getAttribute('aria-keyshortcuts'),'1 ArrowLeft');
      if(mobile)await direct.tap();else await page.keyboard.press('ArrowLeft');
      assert.match(await page.locator('#round').textContent(),/回合 1 /);
      assert.match(await page.locator('#round-description').textContent(),/投递成功/);
      await noHorizontalOverflow(page,mode+' gameplay');
      if(visualDir&&width===390)await page.screenshot({path:join(visualDir,'campaign-'+scheme+'-390-playing.png'),fullPage:true});
      if(width===320){
        await page.evaluate(()=>{document.body.style.zoom='2';});
        await noHorizontalOverflow(page,mode+' zoomed to 200%');
      }
      assert.deepEqual(failures,[]);
      await page.close();
    }
  }

  const page=await browser.newPage({viewport:{width:320,height:568},colorScheme:'light',reducedMotion:'reduce'});
  await page.goto(target+'memory/index.html');
  await page.keyboard.press('Tab');await page.keyboard.press('Tab');await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.testid),'action-begin');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.testid),'action-amber');
  for(const color of ['amber','jade','azure','violet'])await targetIs44(page.getByTestId('action-'+color),'memory '+color);
  const labelSizes=await page.getByTestId('action-violet').evaluate(el=>{
    return [el.clientWidth,el.querySelector('.color-label').getBoundingClientRect().width];
  });
  assert.ok(labelSizes[1]<=labelSizes[0],'full color labels fit without wrapping');
  await noHorizontalOverflow(page,'memory after changing keyboard focus');
  if(visualDir)await page.screenshot({path:join(visualDir,'memory-light-320.png'),fullPage:true});
  await page.getByText('试玩设置',{exact:true}).click();
  const seed=page.getByLabel('试玩种子');
  await seed.fill('4294967296');await page.getByRole('button',{name:'应用种子'}).click();
  assert.equal(await seed.getAttribute('aria-invalid'),'true');
  assert.equal(await seed.inputValue(),'4294967296');
  await seed.fill('8');await page.getByRole('button',{name:'应用种子'}).click();
  assert.equal(await page.locator('#seed').textContent(),'8');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'start');
  await noHorizontalOverflow(page,'320 settings open');
  console.log(JSON.stringify({result:'SIGNED_PLAYER_LAYOUT_PASS',browser:browser.version(),widths,
    schemes,paletteChecks,reducedMotion:true,phoneStartAboveFold:true,zoom200:true,keyboard:true,
    campaignBuildSha256:artifacts.get('campaign').manifest.buildSha256}));
  await page.close();
}finally{
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
