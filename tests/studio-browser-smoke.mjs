/**
 * Beginner Studio E2E against the live loopback commercial server.
 * FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node tests/studio-browser-smoke.mjs
 * Optional: FACTORY_STUDIO_SCREENSHOTS=/tmp/studio-fixture-shots
 */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {startStudioFixture} from './helpers/studio-fixture.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
const screenshots=process.env.FACTORY_STUDIO_SCREENSHOTS?resolve(process.env.FACTORY_STUDIO_SCREENSHOTS):null;
const base='/studio/';
const api=base+'api/';
const fixtureTitle='试玩验收 · 航路练习';
const privateFeedback='先看路线再操作更容易，绕行前想知道会花多少电量。';
const secretLike=/\bgf(?:i|r|t|sr)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
const safeKey=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const contextOptions=width=>({locale:'zh-CN',reducedMotion:'reduce',hasTouch:width<=390,isMobile:width<=390,
  viewport:{width,height:width<=390?844:900}});
const dict=x=>x&&typeof x==='object'&&!Array.isArray(x);
let fixture,browser;
const seenRequests=[],blocked=[],browserErrors=[],workers=[];
const suite=[];
const pass=name=>suite.push(name);
const uiText=(l,part)=>l.filter({hasText:part}).waitFor({state:'visible'});
const endpoint=(input,path,method='GET')=>new URL(input.url()).pathname===path&&input.request().method()===method;
const view=id=>`[data-studio-pane="${id}"]`;
const apiURL=path=>fixture.origin+api+path;
const pageURL=path=>fixture.origin+path;
async function context(width){
  const ctx=await browser.newContext(contextOptions(width));
  await ctx.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin===fixture.origin||['data:','blob:'].includes(u.protocol))return route.continue();
    blocked.push(u.origin+u.pathname);return route.abort();
  });
  // Playwright's serviceWorkers:'block' polyfill itself throws inside opaque sandboxed frames.
  // Observe unexpected workers instead of injecting script into the player.
  ctx.on('serviceworker',()=>workers.push('unexpected Service Worker'));
  ctx.on('request',request=>{
    const u=new URL(request.url());
    if(u.origin!==fixture.origin)return;
    seenRequests.push({url:u.origin+u.pathname+u.search,path:u.pathname,method:request.method(),hasAuthorization:!!request.headers().authorization});
  });
  const page=await ctx.newPage();page.setDefaultTimeout(7000);
  page.on('pageerror',error=>browserErrors.push(error.message));
  return {ctx,page};
}
// Chromium treats loopback as trustworthy and sends its real Secure cookie.
// Playwright's separate Node APIRequestContext filters that cookie on http:.
async function requestInBrowser(page,url,method='GET',data=null,headers={}){
  const out=await page.evaluate(async({url,method,data,headers})=>{
    const r=await fetch(url,{method,mode:'same-origin',credentials:'same-origin',cache:'no-store',redirect:'error',
      headers:{...headers,...data===null?{}:{'Content-Type':'application/json'}},...data===null?{}:{body:JSON.stringify(data)}});
    const bytes=new Uint8Array(await r.arrayBuffer());
    let chars='';for(let i=0;i<bytes.length;i+=16384)chars+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return {body:btoa(chars),headers:Object.fromEntries(r.headers),status:r.status,url:r.url};
  },{url,method,data,headers});
  const payload=Buffer.from(out.body,'base64'), text=()=>payload.toString('utf8');
  return {status:()=>out.status,url:()=>out.url,headers:()=>out.headers,text,body:()=>payload,json:()=>JSON.parse(text())};
}
const rpc=(page,path,method='GET',data=null,headers={})=>requestInBrowser(page,apiURL(path),method,data,headers);
async function pinnedJson(response,expected=200){
  assert.equal(response.status(),expected,'HTTP status: '+new URL(response.url()).pathname);
  assert.match(response.headers()['cache-control']??'',/no-store/i,'private response must not be cached');
  const b=await response.json();
  assert.ok(dict(b),'expected JSON object');
  assert.doesNotMatch(JSON.stringify(b),secretLike,'no raw invite or tenant access key in response');
  return b;
}
async function surfacesFit(page,w){
  const r=await page.evaluate(()=>{
    const d=document.documentElement;return {layout:d.clientWidth,scroll:d.scrollWidth,
      major:[...document.querySelectorAll('body *')].filter(e=>{
        const rect=e.getBoundingClientRect();
        return rect.width>0&&e.getClientRects().length&&rect.right>d.clientWidth+2&&getComputedStyle(e).position!=='fixed';
      }).slice(0,5).map(e=>e.id?'#'+e.id:e.nodeName)};
  });
  assert.ok(Math.abs(r.layout-w)<=20&&r.scroll<=r.layout+1,`Studio horizontal overflow or wrong viewport at ${w}px (${JSON.stringify(r)})`);
}
async function pointerTarget(l){
  const r=await l.boundingBox();
  assert.ok(r&&r.height>=43.9&&r.width>=43.9,`Studio core target below 44×44 CSS px: ${JSON.stringify(r)}`);
}
async function screenshot(page,name){
  if(!screenshots)return;
  await mkdir(screenshots,{recursive:true});
  await page.screenshot({path:join(screenshots,'studio-fixture-'+name+'.png'),animations:'disabled',fullPage:true});
}
async function noClientSecret(page,rawValues=[]){
  const view=await page.evaluate(()=>{
    const s=x=>Object.keys(x).map(k=>k+'='+x.getItem(k)).join('\n');
    return [location.href,document.body.innerText,...[...document.querySelectorAll('input')].map(x=>x.value),
      s(localStorage),s(sessionStorage),document.cookie];
  });
  for(const text of view){
    assert.doesNotMatch(text,secretLike,'frontend exposed an invitation or tenant key');
    assert.ok(rawValues.every(v=>typeof v!=='string'||v.length<20||!text.includes(v)),'frontend exposed a raw invite or Studio session value');
  }
}
async function inviteSession(client,identity,code){
  const {ctx,page}=client;
  const first=await page.goto(pageURL(base+'#invite='+encodeURIComponent(code)),{waitUntil:'domcontentloaded'});
  assert.equal(first?.status(),200,'Studio entry is not served');
  assert.match(first.headers()['referrer-policy']??'',/^no-referrer$/i);
  await page.waitForFunction(()=>!location.hash.includes('invite='));
  const form=page.locator('#studio-login');
  await form.waitFor();
  await pointerTarget(page.locator('#studio-login-submit'));
  const input=page.locator('#studio-invite');
  assert.equal(await input.inputValue(),code,'invitation was not offered in the accept-only form');
  const [set]=await Promise.all([
    page.waitForResponse(r=>endpoint(r,api+'session','POST')),
    page.locator('#studio-login-submit').press('Enter'),
  ]);
  assert.equal(set.status(),201,'real approved invite did not start a Studio session');
  assert.match(set.headers()['cache-control']??'',/no-store/i);
  const receipt=await set.json();
  assert.equal(receipt.tenant?.tenantId,identity.tenantId);
  assert.equal(receipt.actor?.userId,identity.userId);
  assert.doesNotMatch(JSON.stringify(receipt),secretLike,'returned tenant login token');
  assert.ok(!Object.hasOwn(receipt,'token')&&!Object.hasOwn(receipt,'credential')&&!Object.hasOwn(receipt,'sessionToken'),'auth JSON returned secret fields');
  await form.waitFor({state:'hidden'});
  const cookies=await ctx.cookies();
  const privateCookie=cookies.find(c=>c.name==='gf_studio_session'&&c.path===base&&c.httpOnly&&c.secure&&c.sameSite==='Strict');
  assert.ok(privateCookie,'expected an opaque Secure HttpOnly SameSite=Strict cookie scoped to /studio/');
  assert.ok(privateCookie.value.length>=32&&!secretLike.test(privateCookie.value),'Studio session must not be a tenant access key');
  await noClientSecret(page,[code,privateCookie.value]);
  return privateCookie;
}
async function bodyDraft(response,status=200){
  const out=await pinnedJson(response,status);
  assert.ok(dict(out.draft)&&safeKey(out.draft.id)&&safeKey(out.draft.versionId),'missing scoped draft/version identity');
  assert.ok(out.draft.playPath===api+'drafts/'+out.draft.id+'/play','preview must be a session-bound same-origin route without credentials in URL');
  return out.draft;
}
async function choosePane(page,id){
  const tab=page.locator(view(id));await tab.waitFor();await pointerTarget(tab);
  await tab.press('Enter');
}
async function openDraft(page,id){
  const row=page.locator(`[data-draft-id="${id}"]`).first();
  await row.waitFor();
  if(await row.evaluate(e=>e.matches('button,a')))await row.press('Enter');
  else await row.locator('button, a').first().press('Enter');
  await uiText(page.locator('#studio-draft-title'),fixtureTitle);
}
async function play(gamePage,selector='#studio-game-frame'){
  const box=gamePage.locator(selector);
  await box.waitFor();
  assert.equal(await box.getAttribute('sandbox'),'allow-scripts','player frame must not inherit same-origin privileges');
  const pwFrame=gamePage.frameLocator(selector);
  const start=pwFrame.getByTestId('blueprint-start');
  await start.waitFor();await pointerTarget(start);await start.press('Enter');
  const result=pwFrame.getByTestId('blueprint-result'),canvas=pwFrame.locator('canvas');
  assert.ok(await canvas.isVisible(),'game must show a real play surface');
  const direct=pwFrame.getByTestId('action-direct'),detour=pwFrame.getByTestId('action-detour');
  const firstRound=await pwFrame.locator('#round').textContent();
  let rounds=0;
  for(;rounds<24;rounds++){
    if(await result.isVisible())break;
    const visibleHint=await pwFrame.locator('#round-description').innerText();
    const button=/本回合直路有隔断/.test(visibleHint)?detour:direct;
    await button.waitFor();await pointerTarget(button);await button.press('Enter');
  }
  assert.ok(rounds>0&&rounds<24,'play choices did not produce an actual finite round');
  await result.waitFor();
  const outcome=await result.innerText();
  assert.ok(outcome.trim().length>=4&&!/加载中|尚无|占位/.test(outcome),'game must expose meaningful authoritative game outcome');
  assert.notEqual(await pwFrame.locator('#round').textContent(),firstRound,'game did not advance after actual input');
  return {rounds,outcome};
}

try {
  fixture=await startStudioFixture();
  assert.equal(fixture.health.capabilities.blueprint,false,'beginner template path must work without private production signing keys');
  browser=await chromium.launch({headless:true,...executablePath?{executablePath}:{}});
  const a=await context(390);
  const anonymously=await fetch(apiURL('drafts'));assert.equal(anonymously.status,401);
  const cookieA=await inviteSession(a,fixture.alpha,fixture.alpha.invite);
  await surfacesFit(a.page,390);
  assert.equal((await requestInBrowser(a.page,pageURL('/commercial/api'),'POST',{action:'account.me',body:{}})).status(),401,
    'beginner cookie must not confer advanced commercial access');
  assert.doesNotMatch(await a.page.locator('body').innerText(),/访问令牌|构建摘要|JSON|生产批次/);
  pass('one-time invite becomes Studio-only protected session without visible tenant credentials');

  await a.page.locator('#studio-first-game').waitFor();
  assert.equal(await a.page.locator(view('games')).getAttribute('aria-current'),'page');
  await pointerTarget(a.page.locator('#studio-example'));
  assert.ok(!(await pinnedJson(await rpc(a.page,'drafts'))).drafts.length,'new workspace must start with no drafts');
  const [demo]=await Promise.all([
    a.page.waitForResponse(r=>endpoint(r,api+'templates/route-choice/play')),
    a.page.locator('#studio-example').press('Enter'),
  ]);
  assert.equal(demo.status(),200,'example must be a working builtin, not a placeholder');
  await uiText(a.page.locator('#studio-template-preview'),/不会创建草稿/);
  assert.ok((await play(a.page,'#studio-template-frame')).rounds>=1);
  assert.deepEqual((await pinnedJson(await rpc(a.page,'drafts'))).drafts,[],'playing the original example cannot create a draft');
  assert.equal(await a.page.locator('#studio-feedback').isVisible(),false,'example cannot collect project feedback');
  await a.page.locator('#studio-close-template').press('Enter');
  assert.equal(await a.page.locator('#studio-template-frame').count(),0);
  pass('first-run example plays for real but leaves no draft and collects no feedback');

  await a.page.locator('[data-template-id="route-choice"]').waitFor();
  const cards=a.page.locator('#studio-template-list [data-template-id]');
  assert.equal(await cards.count(),3,'the beginner path exposes exactly the three working templates');
  const catalog=await pinnedJson(await rpc(a.page,'templates'));
  assert.deepEqual(catalog.templates.map(x=>x.id).sort(),['dodge-collect','route-choice','sequence-memory']);
  assert.ok((await pinnedJson(await rpc(a.page,'drafts'))).drafts.length===0,'browsing templates cannot create a draft');
  const template=a.page.locator('[data-template-id="route-choice"]');
  await template.locator('[data-template-pick]').press('Enter');
  assert.equal(await a.page.evaluate(()=>document.activeElement?.id),'studio-config-title','selection must announce the new configuration to keyboard users');
  const title=a.page.locator('#studio-name');
  await title.fill(fixtureTitle);
  await a.page.locator('#studio-difficulty').selectOption('normal');
  await a.page.locator('#studio-theme').selectOption('ocean');
  await pointerTarget(a.page.locator('#studio-generate'));
  const [created]=await Promise.all([
    a.page.waitForResponse(r=>endpoint(r,api+'drafts','POST')),
    a.page.locator('#studio-generate').press('Enter'),
  ]);
  const draft=await bodyDraft(created,201);
  assert.equal(draft.title,fixtureTitle);
  assert.equal(draft.templateId,'route-choice');assert.equal(draft.version,1);
  assert.equal(draft.difficulty,'normal');assert.equal(draft.theme,'ocean');
  assert.equal(draft.feedbackCount,0);assert.deepEqual(draft.feedback,[]);
  const draftKey=created.request().headers()['idempotency-key'];
  assert.ok(safeKey(draftKey),'browser must send a stable draft business key');
  const duplicate=await bodyDraft(await rpc(a.page,'drafts','POST',created.request().postDataJSON(),{'Idempotency-Key':draftKey}),201);
  assert.equal(duplicate.id,draft.id,'replay must return the same committed draft instead of costing a second draft');
  assert.equal((await pinnedJson(await rpc(a.page,'drafts'))).drafts.length,1);
  await noClientSecret(a.page,[fixture.alpha.invite,cookieA.value]);
  pass('curated template creates a real private draft with a versioned play path');

  const preview=await requestInBrowser(a.page,pageURL(draft.playPath));
  assert.equal(preview.status(),200);
  assert.match(preview.headers()['content-type']??'',/^text\/html\b/i);
  assert.match(preview.headers()['cache-control']??'',/no-store/i);
  assert.equal(createHash('sha256').update(await preview.body()).digest('hex'),draft.sha256,'preview must serve the exact archived draft bytes');
  assert.match(preview.headers()['content-security-policy']??'',/script-src 'sha256-[A-Za-z0-9+/=]+'/i);
  assert.match(preview.headers()['content-security-policy']??'',/\bsandbox allow-scripts\b/i);
  assert.match(preview.headers()['content-security-policy']??'',/connect-src 'none'/i);
  assert.doesNotMatch(preview.headers()['content-security-policy']??'',/\ballow-same-origin\b|unsafe-inline/, 'game embed must not share the Studio authority or use broad inline script permission');
  await pointerTarget(a.page.locator('#studio-play'));
  await a.page.locator('#studio-play').press('Enter');
  const result=await play(a.page);
  await screenshot(a.page,'play-390');
  pass('real sandboxed player responds to keyboard choices and reaches a visible result');

  const note=a.page.locator('#studio-feedback-text');
  await a.page.locator('#studio-feedback details summary').press('Enter');
  await a.page.locator('#studio-feedback-rating').selectOption('4');
  await note.fill(privateFeedback);
  await pointerTarget(a.page.locator('#studio-feedback-submit'));
  const [saved]=await Promise.all([
    a.page.waitForResponse(r=>endpoint(r,api+'drafts/'+draft.id+'/feedback','POST')),
    a.page.locator('#studio-feedback-submit').press('Enter'),
  ]);
  const noteResponse=await pinnedJson(saved,201);
  assert.equal(noteResponse.feedback?.draftId,draft.id);
  assert.equal(noteResponse.feedback?.versionId,draft.versionId);
  assert.equal(noteResponse.feedback?.comment,privateFeedback);
  assert.equal(noteResponse.feedback?.rating,4);
  assert.ok(safeKey(noteResponse.feedback?.id));
  const noteKey=saved.request().headers()['idempotency-key'];
  assert.ok(safeKey(noteKey),'browser must send a stable feedback business key');
  const repeat=await pinnedJson(await rpc(a.page,'drafts/'+draft.id+'/feedback','POST',saved.request().postDataJSON(),{'Idempotency-Key':noteKey}),201);
  assert.equal(repeat.feedback.id,noteResponse.feedback.id,'note retry must not create a second note');
  const noteRead=await bodyDraft(await rpc(a.page,'drafts/'+draft.id));
  assert.equal(noteRead.versionId,draft.versionId);
  assert.equal(noteRead.feedbackCount,1);
  assert.equal(noteRead.feedback[0].id,noteResponse.feedback.id);
  assert.equal(noteRead.feedback[0].versionId,draft.versionId);
  const stale=await rpc(a.page,'drafts/'+draft.id+'/feedback','POST',{versionId:randomUUID(),rating:5,comment:'不得保存到不匹配版本'});
  assert.equal(stale.status(),409,'client cannot post a note to a different revision');
  pass('feedback persisted only to exact current draft and version');

  await a.page.reload();await choosePane(a.page,'games');await openDraft(a.page,draft.id);
  await uiText(a.page.locator('#studio-feedback-list'),privateFeedback);
  await noClientSecret(a.page,[cookieA.value]);
  await choosePane(a.page,'settings');
  const [signedOut]=await Promise.all([
    a.page.waitForResponse(r=>endpoint(r,api+'session','DELETE')),
    a.page.locator('#studio-signout').press('Enter'),
  ]);
  assert.deepEqual(await pinnedJson(signedOut),{signedOut:true});
  await a.page.locator('#studio-login').waitFor();
  assert.equal((await rpc(a.page,'session')).status(),401,'signing out revokes the Studio session');
  await a.ctx.close();

  const recovered=await context(1440);
  const fresh=await inviteSession(recovered,fixture.alpha,fixture.alpha.reentry);
  assert.notEqual(fresh.value,cookieA.value,'fresh access must not reuse the same browser session');
  await choosePane(recovered.page,'games');await openDraft(recovered.page,draft.id);
  await uiText(recovered.page.locator('#studio-feedback-list'),privateFeedback);
  await surfacesFit(recovered.page,1440);
  const restored=await bodyDraft(await rpc(recovered.page,'drafts/'+draft.id));
  assert.equal(restored.versionId,draft.versionId);
  assert.equal(restored.feedbackCount,1);assert.equal(restored.feedback[0].comment,privateFeedback);
  await screenshot(recovered.page,'my-game-1440');
  await choosePane(recovered.page,'delivery');
  await uiText(recovered.page.locator('#studio-delivery'),/当前仅提供私有试玩/);
  assert.match(await recovered.page.locator('#studio-delivery').innerText(),/不发公开链接.*不提交平台审核.*不收款/s);
  assert.equal(await recovered.page.getByRole('button',{name:/^(?:发布游戏|申请放行|支付|付款|购买)$/}).count(),0);
  pass('same version and note survive reload and freshly authorized owner on desktop');

  const b=await context(320);
  await inviteSession(b,fixture.beta,fixture.beta.invite);
  await choosePane(b.page,'games');await surfacesFit(b.page,320);
  assert.doesNotMatch(await b.page.locator('body').innerText(),new RegExp(fixtureTitle+'|'+privateFeedback),'foreign draft/note leaked into UI');
  assert.equal(await b.page.locator(`[data-draft-id="${draft.id}"]`).count(),0);
  const listing=await pinnedJson(await rpc(b.page,'drafts'));assert.deepEqual(listing.drafts,[]);
  for(const [path,method,payload] of [
    ['drafts/'+draft.id,'GET',null],
    ['drafts/'+draft.id+'/play','GET',null],
    ['drafts/'+draft.id+'/feedback','POST',{versionId:draft.versionId,rating:5,comment:'不应产生跨租户反馈'}],
  ]){
    const rejected=await rpc(b.page,path,method,payload);
    assert.equal(rejected.status(),404,'cross-tenant request exposed draft, preview, or feedback: '+method+' '+path);
    assert.doesNotMatch(await rejected.text(),new RegExp(draft.title+'|'+privateFeedback),'foreign denial returned private content');
  }
  await b.page.locator('#studio-first-game').press('Enter');
  await uiText(b.page.locator('#studio-create-title'),/创建游戏/);
  await surfacesFit(b.page,320);
  await screenshot(b.page,'templates-320');
  pass('second tenant cannot see draft, run preview, or read/write feedback');

  const used=await context(390);
  await used.page.goto(pageURL(base));
  const replay=await rpc(used.page,'session','POST',{inviteCode:fixture.alpha.invite});
  assert.equal(replay.status(),403,'authoritative one-time invite cannot be used twice');
  assert.equal((await rpc(used.page,'drafts/'+draft.id+'/play')).status(),401);
  await used.ctx.close();

  const counters=fixture.forbiddenActivity();
  assert.ok(Object.values(counters).every(n=>n===0),'beginner path mutated production/release/trade/credit data: '+JSON.stringify(counters));
  assert.deepEqual(blocked,[],'browser attempted network outside disposable fixture');
  assert.deepEqual(browserErrors,[],'frontend runtime errors during Studio flow');
  assert.deepEqual(workers,[],'beginner path is not a service-worker or persistence install');
  assert.ok(seenRequests.every(r=>!r.hasAuthorization&&!secretLike.test(r.url)),'browser supplied bearer credentials or invitations in a URL');
  assert.ok(!seenRequests.some(r=>['/commercial/enroll','/commercial/provider/','/storefront/api/'].some(x=>r.path.startsWith(x))),
    'Studio user flow must not send requests to financial or operator endpoints');
  pass('no production batch, release, market, credit mutation or outside network from beginner flow');

  console.log(JSON.stringify({status:'STUDIO_BROWSER_GO',browser:browser.version(),checks:suite,viewportCssPixels:[320,390,1440],
    playedRounds:result.rounds,fixturesOnly:true,externalDeployments:0}));
}finally{
  if(browser)await browser.close();
  if(fixture)await fixture.stop();
}
