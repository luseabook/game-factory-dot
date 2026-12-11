import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

/** Uses the caller's disposable real commercial-server fixture and never contacts a provider. */
export async function exerciseStorefront({origin,listingId,codename,buyerToken,otherToken,peerToken,evidenceRef,previewExpected=false}){
  assert.ok(/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin),'Storefront browser smoke must be a local disposable fixture');
  const {chromium}=createRequire(import.meta.url)('playwright');
  const executablePath=process.env.FACTORY_BROWSER_EXECUTABLE;
  const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  const errors=[],outside=[],publicRequests=[],actions=[];
  const open=async viewport=>{
    const context=await browser.newContext({locale:'zh-CN',viewport,hasTouch:viewport.width<500,isMobile:viewport.width<500,
      serviceWorkers:'block'});
    const page=await context.newPage();page.setDefaultTimeout(7500);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{
      const u=new URL(request.url());if(u.origin!==origin)return;
      if(u.pathname.startsWith('/storefront/api/')||u.pathname==='/commercial/preview/clip')
        publicRequests.push({path:u.pathname,authorization:request.headers().authorization});
      if(u.pathname==='/commercial/api'&&request.method()==='POST'){
        const command=request.postDataJSON();actions.push({action:command?.action,key:request.headers()['idempotency-key']});
      }
    });
    await context.route('**/*',route=>{
      if(new URL(route.request().url()).origin===origin)return route.continue();
      outside.push(route.request().url().slice(0,120));return route.abort();
    });
    return {context,page};
  };
  const text=(page,id,fragment)=>page.locator(id).filter({hasText:fragment}).waitFor({state:'visible'});
  const sign=async(page,value)=>{
    await page.getByLabel('租户访问令牌').fill(value);await page.getByRole('button',{name:'验证身份',exact:true}).click();
    await page.locator('#verified-account').waitFor();
  };
  const noOverflow=async page=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),
    'Storefront must fit real browser viewport');
  const contrast=(fg,bg)=>{
    const luminance=css=>{
      const parts=css.match(/[\d.]+/g)?.slice(0,3).map(x=>Number(x)/255);
      assert.equal(parts?.length,3,`Expected computed RGB, got ${css}`);
      const [r,g,b]=parts.map(s=>s<=.04045?s/12.92:((s+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b;
    };
    const a=luminance(fg),b=luminance(bg);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  };
  async function checkLayout(page){
    const expected=[320,390,768,1280,1440];
    await page.emulateMedia({reducedMotion:'reduce'});
    for(const mode of ['light','dark']){
      const toggle=page.locator('#storefront-theme');
      if(await page.locator('html').getAttribute('data-theme')!==mode)await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'),mode==='dark'?'true':'false');
      for(const width of expected){
        await page.setViewportSize({width,height:820});await noOverflow(page);
        const metrics=await page.evaluate(()=>{
          const a=id=>document.querySelector(id),css=id=>getComputedStyle(a(id));
          const input=a('#search-query');input.focus();
          const minHeight=['#storefront-theme','#search-query','#search-sku','#market-search button[type="submit"]','#clear-search','#listing-grid a']
            .map(sel=>a(sel).getBoundingClientRect().height);
          const result={minHeight,body:css('body').backgroundColor,normal:css('body').color,
            muted:css('.page-head p').color,header:css('.catalog-table thead th').color,
            headerBg:css('.catalog-table thead th').backgroundColor,panel:css('#search-query').backgroundColor,
            border:css('#search-query').borderTopColor,highlight:css('#search-query').outlineColor,
            focusWidth:css('#search-query').outlineWidth,primary:css('#market-search button[type="submit"]').color,
            primaryBg:css('#market-search button[type="submit"]').backgroundColor,
            reduced:getComputedStyle(document.documentElement).getPropertyValue('--motion-in').trim()};
          input.blur();return result;
        });
        assert.ok(metrics.minHeight.every(n=>n>=44),`${width}/${mode} must have 44px targets`);
        assert.ok(contrast(metrics.normal,metrics.body)>=4.5&&contrast(metrics.muted,metrics.body)>=4.5&&
          contrast(metrics.header,metrics.headerBg)>=4.5&&contrast(metrics.primary,metrics.primaryBg)>=4.5,`${width}/${mode} text contrast`);
        assert.ok(contrast(metrics.border,metrics.panel)>=3&&contrast(metrics.highlight,metrics.panel)>=3,`${width}/${mode} focus/control contrast`);
        assert.equal(metrics.focusWidth,'3px',`${width}/${mode} visible keyboard focus`);
        assert.equal(metrics.reduced,'0ms');
      }
    }
  }
  try{
    // Wide public deep link shows the real listing only; it exposes no buyer identity/document fields.
    const desktop=await open({width:1380,height:900});
    await desktop.page.goto(origin+'/storefront/?listing='+encodeURIComponent(listingId));
    await text(desktop.page,'#listing-title',codename);
    assert.match(await desktop.page.locator('#listing-facts').innerText(),/20\.00/);
    assert.equal(await desktop.page.locator('#lock-form').isVisible(),false);
    await noOverflow(desktop.page);
    await desktop.page.getByRole('button',{name:'关闭挂牌详情'}).click();
    await desktop.page.locator('.listing-row').waitFor();
    await checkLayout(desktop.page);
    const anchor=desktop.page.getByRole('link',{name:`查看 ${codename} 详情`});
    await anchor.focus();await desktop.page.keyboard.press('Enter');await desktop.page.locator('#listing-detail').waitFor();
    await desktop.page.keyboard.press('Escape');await desktop.page.locator('#listing-detail').waitFor({state:'hidden'});
    assert.equal(await anchor.evaluate(a=>document.activeElement===a),true,'Escape must restore focus to the listing row link');
    await desktop.context.close();

    const mobile=await open({width:390,height:844}),page=mobile.page;
    await page.goto(origin+'/storefront/');
    await page.locator('.listing-row').waitFor();await noOverflow(page);
    await page.getByLabel('搜索挂牌',{exact:true}).fill('no-such-game-69342');
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    await text(page,'#catalog-state','没有符合条件');
    assert.equal(await page.locator('.listing-row').count(),0);
    await page.getByRole('button',{name:'清除',exact:true}).click();await page.locator('.listing-row').waitFor();
    await page.getByLabel('授权 SKU').selectOption('B');await page.getByRole('button',{name:'搜索',exact:true}).click();
    await text(page,'#catalog-state','没有符合条件');
    await page.getByLabel('授权 SKU').selectOption('A');await page.getByRole('button',{name:'搜索',exact:true}).click();
    await page.getByRole('link',{name:`查看 ${codename} 详情`}).click();
    await text(page,'#listing-title',codename);
    await noOverflow(page);
    assert.equal(await page.locator('#lock-form').isVisible(),false);
    assert.equal(await page.locator('#buyer-proof').isVisible(),false);

    const clipResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/commercial/preview/clip');
    await page.getByRole('button',{name:'播放公开预告',exact:true}).click();
    const clip=await clipResponse;
    if(previewExpected){
      assert.equal(clip.status(),200);assert.equal(clip.headers()['content-type'],'image/apng');
      await page.locator('#clip-image').waitFor({state:'visible'});
      await page.waitForFunction(()=>document.getElementById('clip-image').naturalWidth>0);
    }else{
      assert.equal(clip.status(),404);await text(page,'#clip-state','没有可公开播放的预告');
      assert.equal(await page.locator('#clip-image').getAttribute('src'),null);
    }
    await page.getByRole('button',{name:'前往验证身份'}).click();
    await sign(page,buyerToken);await text(page,'#listing-title',codename);
    assert.ok(await page.locator('#lock-submit').isDisabled());
    await page.getByLabel('买方资格凭据编号').fill('bad-test-only-proof');
    assert.ok(await page.locator('#lock-submit').isDisabled());
    await page.locator('#lock-accept').check();
    const failed=page.waitForResponse(r=>r.request().postDataJSON?.()?.action==='storefront.lock');
    await page.locator('#lock-submit').click();assert.equal((await failed).status(),403);
    await text(page,'#checkout-gate','当前未锁单');

    await page.getByLabel('买方资格凭据编号').fill(evidenceRef);
    let committed;
    await page.route('**/commercial/api',async route=>{
      const req=route.request();
      if(req.method()!=='POST'||req.postDataJSON()?.action!=='storefront.lock'||committed)return route.continue();
      const result=await route.fetch();assert.ok(result.ok(),'Test fixture lock must actually reach the authority');
      committed=await result.json();
      // Simulate a lost network acknowledgment only after the real DB lock commits.
      return route.abort('failed');
    });
    await page.locator('#lock-submit').click();
    await text(page,'#checkout-gate','没有收到确认');await page.getByRole('button',{name:'使用同一请求重试'}).waitFor();
    assert.ok(committed?.purchase?.id);assert.ok(!Object.hasOwn(committed,'order')&&!Object.hasOwn(committed.purchase,'manifest'));
    assert.ok(await page.getByLabel('买方资格凭据编号').getAttribute('readonly')!==null);
    const returned=page.waitForResponse(r=>r.request().postDataJSON?.()?.action==='storefront.lock');
    await page.getByRole('button',{name:'使用同一请求重试'}).click();
    const locked=await returned;assert.ok(locked.ok());const {purchase:order}=await locked.json();
    assert.equal(order.id,committed.purchase.id);
    const locks=actions.filter(x=>x.action==='storefront.lock');
    assert.equal(locks.length,3);assert.ok(locks[0].key&&locks[1].key&&locks[0].key!==locks[1].key&&locks[1].key===locks[2].key);
    await text(page,'#order-detail-title',codename);const orderView=await page.locator('#order-detail').innerText();
    assert.match(orderView,/已锁单/);assert.match(orderView,/尚未发起/);assert.match(orderView,/未换主/);
    assert.ok(orderView.includes(order.id));assert.ok(!page.url().includes(order.id)&&!page.url().includes(evidenceRef));
    await noOverflow(page);
    await page.getByRole('button',{name:'登记已生效合同凭据',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'记录待收款请求',exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'确认买方已准备交割',exact:true}).count(),0);
    await page.getByRole('button',{name:'登记已生效合同凭据',exact:true}).click();
    await text(page,'#order-step-explainer','不能创建或签署合同');
    assert.equal(await page.getByLabel('已生效合同凭据编号').isVisible(),true);
    assert.match(await page.locator('#order-review-facts').innerText(),/订单修订/);
    await page.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal(await page.locator('#order-review').isVisible(),false);
    const unavailable=await page.request.get(origin+'/storefront/api/listings/'+listingId);
    assert.equal(unavailable.status(),404,'locked listing must be withdrawn from the public surface');
    const nowClosed=await page.request.get(origin+'/commercial/preview/clip?listingId='+listingId);
    assert.equal(nowClosed.status(),404,'locked listing must not expose a previously licensed public clip');

    for(const other of [otherToken,peerToken].filter(Boolean)){
      const separate=await open({width:1260,height:720});
      await separate.page.goto(origin+'/storefront/#market-orders');await sign(separate.page,other);
      await text(separate.page,'#order-state','没有可查看的订单');
      assert.equal(await separate.page.locator('.order-row').count(),0);await separate.context.close();
    }
    assert.ok(publicRequests.length>=6&&publicRequests.every(r=>r.authorization===undefined),'Anonymous reads must never use bearer credentials');
    assert.ok(actions.every(x=>['account.me','storefront.purchases','storefront.purchase','storefront.lock'].includes(x.action)),
      'Buyer controls must not call a payments, provider, transfer, contract, or other write action');
    assert.deepEqual(outside,[]);assert.deepEqual(errors,[]);
    return {order};
  }finally{await browser.close();}
}
