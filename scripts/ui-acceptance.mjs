/**
 * Game Factory UI release gate (Chromium, disposable local services only).
 *   FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node scripts/ui-acceptance.mjs
 * Optional: FACTORY_UI_SHOTS=/path/to/output, FACTORY_UI_REPORT=/path/to/report.json
 * See docs/ui-standard.md and scripts/ui-acceptance.md.
 */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {demoCandidates} from '../packages/greenlight/index.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const {chromium}=createRequire(import.meta.url)('playwright');
const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
const widths=[320,390,768,1280,1440];
const allowedOrigins=new Set();
const fixtureEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!(/^(?:FACTORY_|COMMERCIAL_PORT$|PORT$|PREVIEW_PORT$)/).test(k)));
const temp=await mkdtemp(join(tmpdir(),'factory-ui-gate-'));
const screenshots=process.env.FACTORY_UI_SHOTS?resolve(process.env.FACTORY_UI_SHOTS):null;
const reportPath=process.env.FACTORY_UI_REPORT?resolve(process.env.FACTORY_UI_REPORT):null;
const tests=[],children=[];
let browser;
const sanitize=e=>String(e instanceof Error?e.message:e).replace(/\s+/g,' ').slice(0,700);
const sha=x=>createHash('sha256').update(x).digest('hex');
const inviteCode=()=>'gfr_'+randomBytes(32).toString('base64url');
const owner={userId:'fixture-owner',tenantId:'ui-fixture-studio',inviteCode:inviteCode(),token:null};
const buyer={userId:'fixture-shop-owner',tenantId:'ui-fixture-buyers',inviteCode:inviteCode(),token:null};
const fixtureListing={id:'ui-probe-listing-not-live',revision:2,state:'ACTIVE',sku:'A',currency:'CNY',priceMinor:345600,
  codename:'界面验收用挂牌',disclosure:'本地布局夹具，不包含真实授权或资金。'+'a'.repeat(73)+'；用于验证窄屏遇到连续摘要不会横向溢出。'};
const fixtureOrder={id:'ui-probe-order-not-live',listingId:fixtureListing.id,revision:5,state:'HELD',sku:'A',currency:'CNY',priceMinor:345600,
  codename:fixtureListing.codename,contractStatus:'PENDING',paymentStatus:'NOT_STARTED',ownershipStatus:'NOT_TRANSFERRED',
  disputeOpen:false,lockedAt:1700000000000,canRecordContract:true,canRequestPayment:false,canConfirmTransfer:false};
const pause=(ms)=>new Promise(done=>setTimeout(done,ms));
function verify(name,fn){
  return Promise.resolve().then(fn).then(detail=>tests.push({name,ok:true,...detail?{detail}:{}}),err=>tests.push({name,ok:false,detail:sanitize(err)}));
}
const hasText=(locator,pattern)=>locator.filter({hasText:pattern}).waitFor({state:'visible'});
async function availablePort(){
  const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise((ok,no)=>socket.close(e=>e?no(e):ok()));return port;
}
async function server(script,port,path,env){
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,[script],{cwd:root,env:{...fixtureEnv,...env},stdio:['ignore','pipe','pipe']});
  children.push(child);let logs='';
  for(const io of [child.stdout,child.stderr])io.on('data',b=>logs=(logs+b).slice(-2000));
  for(let n=0;n<100;n++){
    try{
      if((await fetch(origin+path,{signal:AbortSignal.timeout(250)})).ok){allowedOrigins.add(origin);return origin;}
    }catch{}
    if(child.exitCode!==null)break;await pause(40);
  }
  throw new Error('Local fixture service not ready: '+script+' '+logs);
}
const contextOptions=(width,height=900,more={})=>({locale:'zh-CN',viewport:{width,height},hasTouch:width<=390,isMobile:width<=390,
  serviceWorkers:'block',reducedMotion:'reduce',...more});
async function isolated(width,options={}){
  const context=await browser.newContext(contextOptions(width,width<=390?844:900,options));
  const unexpected=[],errors=[],writes=[];
  await context.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(allowedOrigins.has(u.origin)||['data:','blob:'].includes(u.protocol))return route.continue();
    unexpected.push(u.origin+u.pathname);return route.abort();
  });
  const page=await context.newPage();page.setDefaultTimeout(3500);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    if(req.method()!=='POST')return;
    const action=req.postDataJSON?.()?.action;
    if(action)writes.push(action);else writes.push(new URL(req.url()).pathname);
  });
  async function close(){await context.close();assert.deepEqual(unexpected,[],'unexpected external resources');assert.deepEqual(errors,[],'page execution errors');}
  return {page,close,writes,context};
}
const authSelector={'commercial':{token:'#token',submit:'#login-button',ready:'#authenticated'},
  storefront:{token:'#buyer-token',submit:'#sign-in-submit',ready:'#verified-account'}};
async function auth(page,surface,identity){
  const s=authSelector[surface];
  await page.locator(s.token).fill(identity.token);await page.locator(s.submit).click();await page.locator(s.ready).waitFor();
}
async function checkMemory(page,secret){
  const leak=await page.evaluate(value=>{
    const contains=storage=>Object.keys(storage).some(k=>k.includes(value)||String(storage.getItem(k)).includes(value));
    return contains(localStorage)||contains(sessionStorage)||location.href.includes(value)||document.cookie.includes(value);
  },secret);
  assert.equal(leak,false,'credential persisted outside current page memory');
}
const themeSelectors='#theme, #market-theme, #storefront-theme, [data-theme-toggle]';
async function theme(page,wanted){
  const scheme=()=>page.evaluate(()=>{
    const root=document.documentElement, ds=root.dataset.theme||document.body.dataset.theme;
    if(['light','dark'].includes(ds))return ds;
    const computed=getComputedStyle(root).colorScheme.trim();
    return ['light','dark'].includes(computed)?computed:null;
  });
  const b=page.locator(themeSelectors).first();
  assert.ok(await b.count(),'visible theme switch missing');
  if(await scheme()!==wanted)await b.click();
  assert.equal(await scheme(),wanted,'theme switch does not set '+wanted);
}
async function noOverflow(page,expectedWidth){
  const box=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,layout:document.documentElement.clientWidth,inner:innerWidth,
    offenders:[...document.querySelectorAll('body *')].filter(e=>{
      if(!e.getClientRects().length||e.closest('[hidden],dialog:not([open])'))return false;
      const r=e.getBoundingClientRect(); return r.width>0&&(r.right>document.documentElement.clientWidth+2)&&getComputedStyle(e).position!=='fixed';
    }).slice(0,4).map(e=>e.id?'#'+e.id:e.tagName.toLowerCase()+(typeof e.className==='string'&&e.className?'.'+e.className.trim().split(/\s+/)[0]:''))}));
  assert.ok(box.scroll<=box.layout+1,`horizontal overflow ${box.scroll}>${box.layout} at ${expectedWidth}px: ${box.offenders.join(',')}`);
  assert.ok(Math.abs(box.layout-expectedWidth)<=20,`layout viewport ${box.layout} does not match ${expectedWidth} CSS px`);
}
async function targets(page,selectors){
  const errors=[];
  for(const selector of selectors){
    const element=page.locator(selector).filter({visible:true}).first();
    if(!await element.count()){errors.push(selector+' missing');continue;}
    const r=await element.boundingBox();
    if(!r||r.height<43.9||r.width<43.9)errors.push(selector+' '+Math.round(r?.width??0)+'×'+Math.round(r?.height??0));
  }
  assert.deepEqual(errors,[],'required pointer target smaller than 44×44 CSS px');
}
async function labelled(page,selectors){
  for(const selector of selectors){
    const count=await page.locator(selector).evaluate(e=>[...e.labels??[]].filter(l=>l.getClientRects().length&&l.innerText.trim()).length);
    assert.ok(count>0,selector+' has no visible associated label');
  }
}
async function titleAndSurfaces(page){
  const values=await page.evaluate(()=>{
    const main=document.querySelector('main');
    const h1=[...main?.querySelectorAll('h1')??[]].find(e=>e.getClientRects().length);
    if(!h1)return null;
    const st=getComputedStyle(h1),base=getComputedStyle(document.body);
    const brandSurfaces=[...document.querySelectorAll('body, .hero, .hero-pattern, .intro, .hero-art, .stage-box')].filter(el=>el.getClientRects().length&&
      el.getBoundingClientRect().width>0&&el.getBoundingClientRect().height>0);
    const decorative=brandSurfaces.flatMap(el=>[null,'::before','::after'].flatMap(pseudo=>{
      const s=getComputedStyle(el,pseudo);return s.display!=='none'&&s.backgroundImage.includes('gradient(')?[el.tagName+'.'+el.className+(pseudo??'')]:[];
    }));
    return {size:parseFloat(st.fontSize),line:parseFloat(st.lineHeight),body:parseFloat(base.fontSize),leading:parseFloat(base.lineHeight),decorative,title:h1.innerText};
  });
  assert.ok(values,'missing visible main h1');
  assert.ok(values.size>=26&&values.size<=32.25,`page title ${values.size}px outside 26–32px`);
  assert.ok(values.line/values.size>=1.18&&values.line/values.size<=1.37,'title line-height outside 1.2–1.35');
  assert.ok(values.body>=14&&values.body<=16&&values.leading/values.body>=1.49&&values.leading/values.body<=1.66,'body type outside 14–16px with 1.5–1.65 line height');
  assert.ok(!/(?:值得做的游戏|每一步都有证据|赋能|无缝|极致)/.test(values.title),'marketing headline instead of a task title');
  assert.deepEqual(values.decorative,[],'decorative gradient present on a main surface');
  assert.equal(await page.locator('.hero-art:visible').count(),0,'decorative hero art takes document-first space');
}
async function colors(page,samples){
  const details=await page.evaluate(samples=>{
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const g=canvas.getContext('2d',{willReadFrequently:true});
    const parse=s=>{g.clearRect(0,0,1,1);g.fillStyle='transparent';g.fillStyle=s;g.fillRect(0,0,1,1);return [...g.getImageData(0,0,1,1).data].map(x=>x/255);};
    const over=(top,below)=>{const a=top[3];return [0,1,2].map(i=>a*top[i]+(1-a)*below[i]).concat(1);};
    const lum=rgb=>rgb.slice(0,3).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4).reduce((a,n,i)=>a+n*[.2126,.7152,.0722][i],0);
    const ratio=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05);};
    function outerColor(e){
      if(!e)return [1,1,1,1];
      return over(parse(getComputedStyle(e).backgroundColor),outerColor(e.parentElement));
    }
    function visible(e){return !!e.getClientRects().length&&getComputedStyle(e).visibility==='visible';}
    return samples.map(([name,selector,kind='text'])=>{
      const node=[...document.querySelectorAll(selector)].find(e=>visible(e)&&!e.matches(':disabled'));
      if(!node)return {name,missing:true};
      const s=getComputedStyle(node),outer=outerColor(node.parentElement),bg=outerColor(node);
      const ownColor=parse(s.color);
      let r=ratio(over(ownColor,bg),bg);const floor=kind==='text'?4.5:3;
      const evidence={foreground:s.color,background:s.backgroundColor};
      if(kind==='boundary'){
        const border=parse(s.borderTopColor);evidence.border=s.borderTopColor;evidence.style=s.borderTopStyle;
        r=Math.max(parseFloat(s.borderTopWidth)>0&&s.borderTopStyle!=='none'?ratio(over(border,outer),outer):0,ratio(bg,outer));
      }
      return {name,ratio:Math.round(r*100)/100,passes:r+0.005>=floor,min:floor,evidence};
    });
  },samples);
  const failures=details.filter(x=>x.missing||!x.passes);
  assert.deepEqual(failures,[],'rendered contrast requirements');
  return details.map(({name,ratio})=>name+' '+ratio+':1').join('; ');
}
async function sharedSemanticTokens(page){
  const result=await page.evaluate(()=>{
    const link=document.querySelector('link[href="/commercial/ui-tokens.css"]');
    const root=getComputedStyle(document.documentElement);
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const g=canvas.getContext('2d',{willReadFrequently:true});
    const value=(name)=>{
      const val=root.getPropertyValue(name).trim();if(!val)return null;
      g.clearRect(0,0,1,1);g.fillStyle='transparent';g.fillStyle=val;g.fillRect(0,0,1,1);
      const rgb=[...g.getImageData(0,0,1,1).data];return rgb[3]===255?rgb.slice(0,3):null;
    };
    const y=rgb=>rgb.map(x=>x/255).map(x=>x<=0.04045?x/12.92:((x+.055)/1.055)**2.4)
      .reduce((a,x,i)=>a+x*[.2126,.7152,.0722][i],0);
    const pairs=[
      ['--accent-ink','--accent',4.5],['--text','--panel',4.5],['--muted','--panel-2',4.5],
      ['--good','--panel',4.5],['--warning','--warning-bg',4.5],['--danger','--error-bg',4.5],
      ['--control-line','--panel',3],['--focus','--panel',3],
    ];
    return {stylesheet:!!link?.sheet,failures:pairs.flatMap(([fg,bg,minimum])=>{
      const v=value(fg),w=value(bg);
      if(!v||!w)return [`${fg}/${bg}: missing/transparent`];
      const a=y(v),b=y(w),score=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      return score>=minimum?[]:[`${fg}/${bg}: ${score.toFixed(2)} < ${minimum}`];
    })};
  });
  assert.ok(result.stylesheet,'commercial console and market must load the same semantic token stylesheet');
  assert.deepEqual(result.failures,[],'semantic palette contrast');
}
async function keyboardFocus(page,selector){
  const actual=await page.locator(selector).evaluate(el=>{
    if(el.disabled)return null;
    const input=el instanceof HTMLInputElement;
    return {input};
  });
  assert.ok(actual,'focus test target unavailable: '+selector);
  // Set keyboard modality, then reach the tested control using keyboard traversal.
  const el=page.locator(selector);await el.focus();
  await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
  const result=await el.evaluate(e=>{
    const s=getComputedStyle(e);
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const g=canvas.getContext('2d',{willReadFrequently:true});
    const parse=c=>{g.clearRect(0,0,1,1);g.fillStyle='transparent';g.fillStyle=c;g.fillRect(0,0,1,1);return [...g.getImageData(0,0,1,1).data].map(x=>x/255);};
    const over=(a,b)=>[0,1,2].map(i=>a[3]*a[i]+(1-a[3])*b[i]).concat(1);
    const bg=node=>node?over(parse(getComputedStyle(node).backgroundColor),bg(node.parentElement)):[1,1,1,1];
    const y=c=>c.slice(0,3).map(x=>x<=0.04045?x/12.92:((x+.055)/1.055)**2.4)
      .reduce((a,x,i)=>a+x*[.2126,.7152,.0722][i],0);
    const basis=bg(e.parentElement),ink=over(parse(s.outlineColor),basis);
    const a=y(ink),b=y(basis),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    return {focused:document.activeElement===e,pseudo:e.matches(':focus-visible'),width:parseFloat(s.outlineWidth),
      style:s.outlineStyle,offset:s.outlineOffset,ratio:Math.round(ratio*100)/100,ring:s.outlineColor};
  });
  assert.ok(result.focused&&result.pseudo&&result.width>=2&&result.style!=='none'&&result.ratio>=3,
    'missing keyboard focus outline ≥2px and 3:1 on '+selector+': '+JSON.stringify(result));
}
async function motion(page){
  const q=await page.evaluate(()=>{
    const duration=s=>s.split(',').map(x=>parseFloat(x)*(x.trim().endsWith('ms')?1:1000)).filter(Number.isFinite);
    const samples=[...document.querySelectorAll('main, button, dialog[open], nav a, [aria-expanded]')]
      .filter(e=>e.getClientRects().length);
    const delays=samples.flatMap(e=>{const s=getComputedStyle(e);return Math.max(0,...duration(s.transitionDuration),...(s.animationName==='none'?[]:duration(s.animationDuration)))>60
      ?[e.id||e.tagName]:[];});
    return {requested:matchMedia('(prefers-reduced-motion: reduce)').matches,smooth:getComputedStyle(document.documentElement).scrollBehavior==='smooth',delays};
  });
  assert.ok(q.requested&&!q.smooth&&!q.delays.length,'reduced motion not respected: '+JSON.stringify(q));
}
async function primary(page,rootSel,selector='button.primary, .button.accent, button.dark, [data-intent=primary], [data-variant=primary]'){
  const controls=page.locator(rootSel).locator(selector).filter({visible:true});
  assert.equal(await controls.count(),1,rootSel+' must contain exactly one visible primary action');
  const title=(await controls.first().innerText()).trim();
  assert.ok(title.length>1&&!/[。！？]$/.test(title),'primary action has no clear short label');
}
async function modal(page,opener,dialogSelector,options={}){
  await opener.focus();await page.keyboard.press('Enter');
  const d=page.locator(dialogSelector);await d.waitFor();
  assert.equal(await d.evaluate(e=>e instanceof HTMLDialogElement&&e.matches(':modal')),true,'dialog is not native modal');
  assert.ok(await d.evaluate(e=>!!document.getElementById(e.getAttribute('aria-labelledby'))?.innerText.trim()),'dialog missing accessible title reference');
  if(options.ready)await options.ready();
  if(options.firstFocus)assert.equal(await page.evaluate(()=>document.activeElement?.id),options.firstFocus,'dialog focus does not land on safe action');
  const visited=new Set();
  let outside=0;
  for(let i=0;i<12;i++){
    await page.keyboard.press('Tab');
    const dest=await d.evaluate(e=>{
      const active=document.activeElement;
      return active===document.body?'browser-chrome':e.contains(active)?(active.id||active.tagName):'external';
    });
    assert.notEqual(dest,'external','Tab escaped modal into background page');
    if(dest==='browser-chrome')outside++;else visited.add(dest);
  }
  assert.ok(visited.size>=2&&outside<=6,'native dialog focus cycle is incomplete');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await d.evaluate(e=>document.activeElement===document.body||e.contains(document.activeElement)),true,'reverse Tab escaped modal');
  if(options.more)await options.more(d);
  await page.keyboard.press('Escape');await d.waitFor({state:'hidden'});
  assert.equal(await opener.evaluate(e=>document.activeElement===e),true,'closing dialog did not restore trigger focus');
}
async function picture(page,name){
  if(!screenshots)return;
  await mkdir(screenshots,{recursive:true});await page.evaluate(()=>window.scrollTo(0,0));
  await page.screenshot({path:join(screenshots,'fixture-'+name+'.png'),animations:'disabled',fullPage:true});
}

const paletteSamples={
  commercial:[
    ['body','body'],['title','main h1'],['login label','label[for=token]'],['login assistance','#token-help'],
    ['primary text','#login-button'],['primary boundary','#login-button','boundary'],['password boundary','#token','boundary'],
  ],
  storefront:[
    ['body','body'],['title','main h1'],['search label','label[for=search-query]'],['catalog feedback','#catalog-state'],
    ['search text','#market-search [type=submit]'],['search boundary','#market-search [type=submit]','boundary'],
    ['search field boundary','#search-query','boundary'],['buyer token boundary','#buyer-token','boundary'],
  ],
  internal:[
    ['body','body'],['title','main h1'],['internal summary','.page-intro p, #pipeline p'],['new-batch primary','[data-jump=intake]'],
    ['new-batch boundary','[data-jump=intake]','boundary'],
  ]
};
const surfaceSelect={
  commercial:{target:['#login-button','#token','#theme'],focus:'#token',labels:['#token'],primary:'#login-form'},
  storefront:{target:['#market-search [type=submit]','#search-query','#search-sku','#sign-in-submit','#buyer-token'],
    focus:'#search-query',labels:['#search-query','#search-sku','#buyer-token'],primary:'#market-search'},
  internal:{target:['#demo','#submit-batch','#refresh','#theme'],focus:'#demo',labels:[]}
};
async function design(surface,url){
  const s=surfaceSelect[surface];
  for(const width of widths){
    const env=await isolated(width),{page}=env;
    try{
      const response=await page.goto(url,{waitUntil:'domcontentloaded'});
      await verify(`${surface} ${width}px document status and privacy headers`,async()=>{
        assert.ok(response?.ok(),'HTTP '+response?.status());
        const csp=response.headers()['content-security-policy'];
        for(const directive of ["default-src 'none'","script-src 'self'","connect-src 'self'","frame-ancestors 'none'"])
          assert.ok(csp?.includes(directive),'missing HTML Content-Security-Policy: '+directive);
      });
      await verify(`${surface} ${width}px layout and target sizes`,async()=>{
        await noOverflow(page,width);await targets(page,s.target);await labelled(page,s.labels);
        if(s.primary)await primary(page,s.primary);
      });
      for(const wanted of ['light','dark']){
        await verify(`${surface} ${width}px ${wanted} contrast and outline`,async()=>{
          await theme(page,wanted);await noOverflow(page,width);await keyboardFocus(page,s.focus);
          const detail=await colors(page,paletteSamples[surface]);
          if(surface!=='internal'&&(width===390||width===1440))await sharedSemanticTokens(page);
          if(width===390||width===1440)await picture(page,`${surface}-${width}-${wanted}`);
          return detail;
        });
      }
      if(width===390||width===1440)await verify(`${surface} ${width}px type scale, neutral surfaces and reduced motion`,async()=>{
        const errors=[];
        for(const test of [titleAndSurfaces,motion])try{await test(page);}catch(e){errors.push(sanitize(e));}
        assert.deepEqual(errors,[]);
      });
    }catch(error){await verify(`${surface} ${width}px fixture loads`,()=>{throw error;});}
    finally{await verify(`${surface} ${width}px no external requests/errors`,env.close);}
  }
  await verify(`${surface} equivalent CSS reflow for 200% desktop zoom`,async()=>{
    const env=await isolated(640,{deviceScaleFactor:2});
    try{
      await env.page.goto(url,{waitUntil:'domcontentloaded'});await noOverflow(env.page,640);await targets(env.page,s.target);
      return '1280 / 2 = 640 CSS px at scale-factor 2; browser CSS viewport proxy, not OS/font zoom';
    }finally{await env.close();}
  });
}

async function choosePane(page,name){
  const dest=page.locator('[data-pane="'+name+'"]');
  if(!await dest.isVisible())await page.locator('#menu-toggle').click();
  await dest.click();
}
async function commercialBehavior(origin){
  const env=await isolated(390),{page,writes}=env;
  try{
    await page.goto(origin+'/commercial/');
    await verify('commercial guest sees access controls rather than workspace modules',async()=>{
      await page.locator('#login').waitFor();
      assert.equal(await page.locator('#nav').isVisible(),false);
      assert.equal(await page.locator('#menu-toggle').isVisible(),false);
      assert.equal(await page.locator('#theme').isVisible(),true);
      assert.equal(await page.locator('#workspace-home').isVisible(),false);
      await noOverflow(page,390);
    });
    await verify('commercial fixture staged/role wording is explicit',async()=>{
      await hasText(page.locator('#stage'),/预生产|演练|受控|未配置|未确认/);
      await auth(page,'commercial',owner);await checkMemory(page,owner.token);
    });
    if(!await page.locator('#authenticated').isVisible())return;
    await verify('commercial authenticated arrival prioritizes work, projects and blocks',async()=>{
      const home=page.locator('#workspace-home');
      await page.locator('#workspace-home[data-home-state=ready]').waitFor();
      for(const lane of ['work','projects','blocked'])await home.locator('[data-home-'+lane+']').waitFor();
      assert.equal(await home.locator('[data-home-project]').count(),0,'empty tenant must not show seeded or cross-tenant projects');
      assert.equal(writes.filter(x=>['production.intake','production.decide'].includes(x)).length,0);
      await noOverflow(page,390);await picture(page,'commercial-home-empty-390');
    });
    await verify('commercial home distinguishes a failed refresh and offers keyboard recovery',async()=>{
      const url=origin+'/commercial/api', home=page.locator('#workspace-home');
      let rejectRead=true;
      const intercept=async route=>{
        if(rejectRead&&route.request().postDataJSON()?.action==='production.list')
          return route.fulfill({status:503,contentType:'application/json',body:'{"error":{"code":"PROBE_READ_FAILED"}}'});
        return route.continue();
      };
      await page.route(url,intercept);
      try{
        await page.locator('#reload-pane').click();
        await page.locator('#workspace-home[data-home-state=error]').waitFor();
        await hasText(home.getByRole('status'),/上次读取|未确认/);
        const retry=home.locator('[data-home-retry]');
        await retry.waitFor();
        rejectRead=false;
        await retry.focus();await page.keyboard.press('Enter');
        await page.locator('#workspace-home[data-home-state=ready]').waitFor();
        assert.equal(await page.evaluate(()=>document.activeElement?.id),'home-title');
      }finally{await page.unroute(url,intercept);}
    });
    await verify('commercial 390px menu is collapsed, keyboard-operable and scoped',async()=>{
      const menu=page.locator('#menu-toggle'), nav=page.locator('#nav');
      assert.ok(await menu.isVisible(),'mobile navigation toggle missing');
      assert.equal(await menu.getAttribute('aria-controls'),'nav');
      assert.equal(await menu.getAttribute('aria-expanded'),'false');
      assert.equal(await nav.isVisible(),false);
      await menu.focus();await page.keyboard.press('Enter');
      assert.equal(await menu.getAttribute('aria-expanded'),'true');
      assert.ok(await nav.isVisible());
      await targets(page,['#menu-toggle','[data-pane="runner"]']);
      await choosePane(page,'production');await noOverflow(page,390);
    });
    await verify('commercial native review: no write before confirm, keeps fields, restores focus',async()=>{
      await choosePane(page,'production');
      await page.locator('#command-select').selectOption('production.intake');
      await page.locator('#arg-batchId').fill('ui-visual-fixture');
      await page.locator('#arg-coderId').fill('fixture-coder');
      await page.locator('#arg-candidates').fill(JSON.stringify(demoCandidates()));
      const count=writes.filter(x=>x==='production.intake').length;
      await primary(page,'#command-form');
      const trigger=page.locator('#review-command');
      await modal(page,trigger,'#review',{firstFocus:'cancel-review',more:async()=>{
        await primary(page,'#review');await targets(page,['#cancel-review','#submit-review','#close-review']);
        const [a,b]=await Promise.all([page.locator('#cancel-review').boundingBox(),page.locator('#submit-review').boundingBox()]);
        assert.ok(b.y>=a.y-1&&(b.y>a.y+1||b.x>a.x),'confirm must follow cancel');
        assert.equal(writes.filter(x=>x==='production.intake').length,count,'opening/canceling review triggered a write');
        await noOverflow(page,390);await picture(page,'commercial-review-390');
      }});
      assert.equal(await page.locator('#arg-batchId').inputValue(),'ui-visual-fixture');
    });
    for(const name of ['projects','tenants','ops','qa']){
      await verify('commercial '+name+' narrow authenticated view',async()=>{
        await choosePane(page,name);await page.locator('#pane-title').waitFor();
        if(name==='ops')await page.locator('#ops-dashboard[data-state=ready]').waitFor();
        await noOverflow(page,390);
        if(name==='projects')await titleAndSurfaces(page);
        if(name==='ops')assert.match(await page.locator('#ops-dashboard').innerText(),/没有在线探测|不代表在线/);
        if(name==='qa')assert.match(await page.locator('#pane-notice').innerText(),/不会发布|不代签|不能/);
        if(name==='projects'||name==='ops')await picture(page,'commercial-'+name+'-390');
      });
    }
    await verify('commercial authentication does not silently auto-resume after reload',async()=>{
      await page.reload();await page.locator('#login').waitFor();
      assert.equal(await page.locator('#authenticated').isVisible(),false);await checkMemory(page,owner.token);
    });
  }finally{await verify('commercial workflow no external requests/errors',env.close);}
}

async function storefrontBehavior(origin){
  const env=await isolated(320),{page}=env;
  let catalog='real', detailFixture=false;
  try{
    // Real closed capability first. Deliberate read-only fixtures below exercise
    // transient/long-content/modal layouts. Live lock and payments are never stubbed here.
    await page.route('**/storefront/api/listings**',async route=>{
      const u=new URL(route.request().url());
      if(u.pathname.endsWith('/'+fixtureListing.id)&&detailFixture){
        await pause(170);return route.fulfill({json:{listing:fixtureListing}});
      }
      if(u.pathname!=='/storefront/api/listings'||catalog==='real')return route.fallback();
      await pause(140);
      if(catalog==='failed')return route.fulfill({status:503,json:{error:{code:'LOCAL_TEST_FAILURE'}}});
      return route.fulfill({json:{listings:catalog==='empty'?[]:[fixtureListing],nextCursor:null}});
    });
    await page.route('**/commercial/api',route=>{
      const req=route.request();
      if(req.headers().authorization!=='Bearer '+buyer.token)return route.fallback();
      const payload=req.postDataJSON();
      if(payload?.action==='storefront.purchases')return route.fulfill({json:{purchases:[fixtureOrder],nextCursor:null}});
      if(payload?.action==='storefront.purchase')return route.fulfill({json:{purchase:fixtureOrder}});
      return route.fallback();
    });
    await page.goto(origin+'/storefront/');
    await verify('storefront distinguishes closed, loading, empty and recoverable error',async()=>{
      const state=page.locator('#catalog-state');
      await hasText(state,/未开放|未配置/);assert.equal(await page.locator('#listing-grid a').count(),0);
      catalog='empty';await page.getByRole('button',{name:'搜索',exact:true}).click();
      await hasText(state,/正在读取|加载中/);
      await hasText(state,/没有符合|没有公开挂牌/);
      catalog='failed';await page.getByRole('button',{name:'搜索',exact:true}).click();
      await hasText(state,/无法读取|读取失败|重试/);
      assert.equal(await state.getAttribute('role'),'status');
      catalog='one';await page.getByRole('button',{name:'搜索',exact:true}).click();
      await page.locator('#listing-grid a').waitFor();await noOverflow(page,320);
    });
    await verify('storefront native listing dialog, focus return, and no unauthenticated proof input',async()=>{
      catalog='one';detailFixture=true;
      if(!await page.locator('#listing-grid a').count())await page.getByRole('button',{name:'搜索',exact:true}).click();
      const trigger=page.getByRole('link',{name:`查看 ${fixtureListing.codename} 详情`});
      await modal(page,trigger,'#listing-detail',{
        ready:()=>hasText(page.locator('#listing-title'),fixtureListing.codename),
        more:async()=>{
          assert.equal(await page.locator('#lock-form').isVisible(),false);
          assert.equal(await page.locator('#buyer-proof').isVisible(),false);
          await targets(page,['#close-listing','#load-clip','#login-to-buy']);
          await noOverflow(page,320);await picture(page,'storefront-listing-320');
        }
      });
    });
    await verify('storefront order terms keep locked, contract, payment and ownership separate',async()=>{
      await auth(page,'storefront',buyer);await checkMemory(page,buyer.token);
      const button=page.locator('#order-grid button, #order-grid a').first();
      await button.click();const card=page.locator('#order-detail');
      await card.waitFor();const text=await card.innerText();
      assert.match(text,/已锁单/);assert.match(text,/待核验/);assert.match(text,/尚未发起/);assert.match(text,/未换主/);
      assert.doesNotMatch(text,/项目已交割|合同状态已生效|已核收款/);
      assert.ok(!page.url().includes(fixtureOrder.id),'private order ID in URL');
      const trigger=page.getByRole('button',{name:'登记已生效合同凭据',exact:true});
      const before=env.writes.length;
      await modal(page,trigger,'#order-review',{
        ready:()=>hasText(page.locator('#order-step-explainer'),/不能创建或签署合同/),
        more:async()=>{
          await labelled(page,['#contract-ref']);await primary(page,'#order-review');
          await targets(page,['#close-order-review','#cancel-order-review','#order-step-submit']);
          await noOverflow(page,320);
        }
      });
      assert.equal(env.writes.length,before,'order review UI attempted a financial or contract write');
      await picture(page,'storefront-order-320');
      await page.reload();await page.locator('#sign-in').waitFor();await checkMemory(page,buyer.token);
    });
  }finally{await verify('storefront workflow no external requests/errors',env.close);}
}
async function internalBehavior(origin){
  const env=await isolated(390),{page,writes}=env;
  try{
    await page.goto(origin+'/');
    await verify('internal demo is labelled and never auto-submits',async()=>{
      assert.match(await page.locator('main').innerText(),/演示数据不代表市场调研/);
      assert.ok(await page.locator('#submit-batch').isDisabled());
      const before=writes.length;await page.locator('#demo').focus();await page.keyboard.press('Enter');
      await hasText(page.locator('#draft-count'),/10\s*\/\s*10/);
      assert.ok(await page.locator('#submit-batch').isEnabled());
      assert.equal(writes.length,before,'demo load wrote a production batch');await noOverflow(page,390);
      await primary(page,'.intake-preview');
    });
    await verify('internal console flags external tenants and real payments as not available',async()=>{
      assert.match(await page.locator('body').innerText(),/(?:不开放|未开放)[^。]*外部租户[^。]*(?:真实付款|实款)/);
    });
  }finally{await verify('internal workflow no external requests/errors',env.close);}
}
async function existingBehavior(){
  const suites=[
    ['real storefront released fixture, licensed preview and one locked order after lost acknowledgment',
      ['--test','--test-name-pattern=scoped Runner production and market','tests/commercial-server-flow.test.mjs'],{FACTORY_STOREFRONT_BROWSER:'1'}],
    ['real two-listing storefront comparison, licensed preview and authorized lock',
      ['apps/commercial-console/storefront-comparison-smoke.mjs'],{}],
    ['commercial actual project and scoped billing sandbox smoke',['apps/commercial-console/browser-smoke.mjs'],{}],
    ['project prefill and unshared signed evidence in actual Chromium',['apps/commercial-console/project-workflow-browser-smoke.mjs'],{}],
    ['managed enrollment, unauthorised retries, role scope and credential rotation in Chromium',
      ['--test','tests/commercial-tenant-onboarding.test.mjs'],{FACTORY_TENANT_BROWSER:'1'}],
    ['internal actual batch, build, probe and authenticated trial smoke',['apps/web-console/browser-smoke.mjs'],{}],
    ['signed H5 campaigns and player verified in Chromium',['packages/blueprint-engine/browser-smoke.mjs'],{}],
  ];
  for(const [name,args,extra] of suites)await verify(name,()=>new Promise((ok,no)=>{
    const child=spawn(process.execPath,args,{cwd:root,env:{...fixtureEnv,...extra,...executablePath?{FACTORY_BROWSER_EXECUTABLE:executablePath}:{}},stdio:['ignore','pipe','pipe']});
    children.push(child);let log='';
    for(const io of [child.stdout,child.stderr])io.on('data',data=>log=(log+data).slice(-7500));
    const timer=setTimeout(()=>child.kill('SIGTERM'),90000);
    child.once('error',err=>{clearTimeout(timer);no(err);});
    child.once('exit',(code,signal)=>{
      clearTimeout(timer);
      if(code!==0)no(Error('Smoke failed ('+(signal??code)+'): '+log.split(/\r?\n/).filter(x=>x.trim()).slice(-13).join(' ').slice(0,650)));
      else if(/storefront released fixture/.test(name)&&!/commercial HTTP: scoped Runner production and market/.test(log))no(Error('Could not confirm storefront smoke executed'));
      else if(/real two-listing storefront/.test(name)&&!/POPULATED_MARKET_COMPARISON_LOCK_PASSED/.test(log))
        no(Error('Could not confirm comparison, preview and authorized lock executed'));
      else ok(log.split(/\r?\n/).filter(l=>l.includes('PASS')||l.includes('commercial HTTP:')).slice(-2).join('; ')||'local fixture Chromium behavior passed');
    });
  }));
}

try {
  const principals=join(temp,'identities.json'),authority=join(temp,'authority.json');
  await writeFile(principals,JSON.stringify({principals:[{userId:'unused-fixture-legacy',role:'owner',tenantId:'unused-legacy',tokenHash:sha(randomBytes(32))}]}),{mode:0o600});
  await writeFile(authority,JSON.stringify({tenants:{enabled:true,workspaces:[owner,buyer].map(a=>({
    tenantId:a.tenantId,ownerUserId:a.userId,workspaceName:a===owner?'界面验收工作室':'界面验收买方',
    enrollmentId:'baseline-'+a.tenantId,codeSha256:sha(a.inviteCode),validUntil:Date.now()+600000,approved:true,
  }))}}),{mode:0o600});
  const cPort=await availablePort(), hPort=await availablePort(), pPort=await availablePort();
  const commercial=await server('apps/commercial-server/server.mjs',cPort,'/commercial/health',{
    COMMERCIAL_PORT:String(cPort),FACTORY_COMMERCIAL_IDENTITIES:principals,FACTORY_COMMERCIAL_AUTHORITY:authority,
    FACTORY_COMMERCIAL_DB:join(temp,'commercial.sqlite'),
  });
  for(const a of [owner,buyer]){
    const out=await fetch(commercial+'/commercial/enroll',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({inviteCode:a.inviteCode})});
    assert.equal(out.status,200,'disposable managed principal enrollment must succeed');
    a.token=(await out.json()).credential.token;
    assert.match(a.token,/^gft_/,'test must use managed credentials');
  }
  const internal=await server('apps/control-plane/server.mjs',hPort,'/api/health',{
    PORT:String(hPort),PREVIEW_PORT:String(pPort),FACTORY_DB:join(temp,'internal.sqlite'),FACTORY_TEST_FIXTURES:'1',
  });
  allowedOrigins.add('http://127.0.0.1:'+pPort);
  browser=await chromium.launch({headless:true,...executablePath?{executablePath}:{}});
  await design('commercial',commercial+'/commercial/');
  await design('storefront',commercial+'/storefront/');
  await design('internal',internal+'/');
  await commercialBehavior(commercial);await storefrontBehavior(commercial);await internalBehavior(internal);
  await existingBehavior();
} catch(error) {
  tests.push({name:'acceptance setup/execution',ok:false,detail:sanitize(error)});
} finally {
  const browserVersion=browser?.version()??null;
  if(browser)await browser.close();
  for(const child of children)if(child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit').catch(()=>{});}
  await rm(temp,{recursive:true,force:true});
  const passed=tests.filter(t=>t.ok).length,failed=tests.length-passed;
  const result={status:failed||!tests.length?'NO-GO':'GO',browser:browserVersion,passed,failed,widths,fixturesOnly:true,
    exclusions:['external providers and payments','real user data','physical iOS/Android or Douyin clients','full automated WCAG conformance','game art taste and manual review'],tests};
  if(reportPath){await mkdir(dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(result,null,2)+'\n',{mode:0o600});}
  console.log(`${result.status} · Chromium ${browserVersion??'not run'} · ${passed} passed, ${failed} failed`);
  for(const failure of tests.filter(t=>!t.ok))console.error('× '+failure.name+' — '+failure.detail);
  if(result.status!=='GO')process.exitCode=1;
}
