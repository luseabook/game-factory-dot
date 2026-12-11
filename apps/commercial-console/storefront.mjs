import {encodeBase64,isRecord,isToken,keepCommand,makeCommercialApi,makeKey,safeText} from './client.mjs';

const $=id=>document.getElementById(id), api=makeCommercialApi();
const SESSION='game-factory:commercial-token';
const THEME='factory-commercial-theme';
const roles=new Set(['buyer','owner']);
const key=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(x);
const evidenceRef=x=>typeof x==='string'&&x.length>=1&&x.length<=160&&x===x.trim()&&!/[\u0000-\u001f\u007f]/.test(x);
const minor=x=>Number.isSafeInteger(x)&&x>0&&x<=1_000_000_000_000;
const cursor=x=>x===null||typeof x==='string'&&x.length>0&&x.length<=800&&!/[\u0000-\u0020\u007f]/.test(x);
const phases={HELD:'已锁单',MOVED:'项目已交割',CLOSED_UNSOLD:'未成交，订单已关闭'};
const contracts={PENDING:'待核验',EFFECTIVE:'已生效'};
const payments={NOT_STARTED:'尚未发起',PENDING:'待机构回执',UNKNOWN:'收款状态待核对',NOT_ACCEPTED:'机构未受理',RECEIVED:'已核收款',
  REFUND_PENDING:'退款待回执',REFUND_UNKNOWN:'退款状态待核对',REFUND_NOT_ACCEPTED:'退款未受理',REFUNDED:'已核退款'};
const ownership={NOT_TRANSFERRED:'未换主',TRANSFERRED:'已换主'};
const orderSteps={
  record_contract:{gate:'canRecordContract',label:'登记已生效合同凭据',submit:'确认登记凭据',proof:true,
    explain:'登记此订单已生效的合同凭据供服务端核验。此操作不能创建或签署合同。',
    confirmed:o=>o.contractStatus==='EFFECTIVE',done:'已核对合同凭据，合同状态为已生效。'},
  request_payment:{gate:'canRequestPayment',label:'记录待收款请求',submit:'确认生成待收款指令',
    explain:'只在本系统登记待收款指令，不发起扣款、不向外部机构发请求。实际收款必须有授权机构的核验回执。',
    confirmed:o=>o.paymentStatus!=='NOT_STARTED',done:'已登记收款指令；此操作没有发起付款。'},
  confirm_transfer:{gate:'canConfirmTransfer',label:'确认买方已准备交割',submit:'确认买方准备就绪',
    explain:'只记录买方一方已准备交割。此操作不改变项目权属，不替代卖方确认或正式交割。',
    confirmed:o=>o.buyerConfirmed===true,done:'已记录买方确认；这不是项目换主。'},
};
const yuan=new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY',minimumFractionDigits:2});
const clock=new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const fmt=x=>yuan.format(x/100);
const asDate=x=>Number.isSafeInteger(x)&&x>=0&&x<=8_639_999_900_000_000?clock.format(new Date(x)):'未记录';
const detail=$('listing-detail');
const orderReview=$('order-review');
let token='',actor=null,identityEpoch=0,connecting=false,ordersEpoch=0,purchaseEpoch=0,lookupId=null;
let searchEpoch=0,detailsEpoch=0,clipEpoch=0,activeListing=null,activeSelection=null,restoreFocus=null,signThenOpen=null;
let catalogAbort=null,more=null,catalogTotal=0,ordersMore=null,orderCount=0,lockBusy=false,lockRequest=null;
let currentPurchase=null,orderStep=null,stepBusy=false,stepFocus=null;
const seen=new Set(),seenOrders=new Set();
const compareSelection=new Map();
let compareEpoch=0;

const notice=(id,text='',kind='')=>{const box=$(id);box.textContent=text;box.dataset.kind=kind;};
const el=(tag,value='',cls='')=>{
  const t=document.createElement(tag);if(value)t.textContent=value;if(cls)t.className=cls;return t;
};
const facts=(node,values)=>node.replaceChildren(...values.map(([label,value])=>{
  const box=el('div');box.append(el('dt',label),el('dd',String(value)));return box;
}));
const clean=x=>safeText(x,300).trim();
function readListing(x){
  if(!isRecord(x)||!key(x.id)||!Number.isSafeInteger(x.revision)||x.revision<1||x.state!=='ACTIVE'||
    !['A','B'].includes(x.sku)||x.currency!=='CNY'||!minor(x.priceMinor)||!clean(x.codename)||!clean(x.disclosure))throw Error('公开挂牌回执缺少可核对字段。');
  return {id:x.id,revision:x.revision,codename:safeText(x.codename,60),sku:x.sku,priceMinor:x.priceMinor,disclosure:clean(x.disclosure)};
}
function readPurchase(x){
  if(!isRecord(x)||!key(x.id)||!key(x.listingId)||!Number.isSafeInteger(x.revision)||x.revision<1||
    !Object.hasOwn(phases,x.state)||!Object.hasOwn(contracts,x.contractStatus)||!Object.hasOwn(payments,x.paymentStatus)||
    !Object.hasOwn(ownership,x.ownershipStatus)||typeof x.disputeOpen!=='boolean'||!clean(x.codename)||
    !['A','B'].includes(x.sku)||x.currency!=='CNY'||!minor(x.priceMinor))throw Error('没收到可核对的订单回执。');
  return {id:x.id,listingId:x.listingId,codename:safeText(x.codename,60),sku:x.sku,priceMinor:x.priceMinor,
    state:x.state,revision:x.revision,lockedAt:x.lockedAt,contractStatus:x.contractStatus,paymentStatus:x.paymentStatus,
    ownershipStatus:x.ownershipStatus,disputeOpen:x.disputeOpen,
    canRecordContract:x.canRecordContract===true,canRequestPayment:x.canRequestPayment===true,canConfirmTransfer:x.canConfirmTransfer===true,
    buyerConfirmed:typeof x.buyerConfirmed==='boolean'?x.buyerConfirmed:null,sellerConfirmed:typeof x.sellerConfirmed==='boolean'?x.sellerConfirmed:null};
}
async function catalogJson(path,{signal}={}){
  const result=await fetch(path,{headers:{Accept:'application/json'},method:'GET',mode:'same-origin',credentials:'omit',
    cache:'no-store',redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(9000),...(signal?[signal]:[])])});
  if(!result.ok)throw Object.assign(new Error('公开目录读取未成功。'),{status:result.status});
  return result.json();
}
function address(){
  const url=new URL(location.href), q=safeText(url.searchParams.get('q')??'',80).trim();
  const rawSku=url.searchParams.get('sku'),rawListing=url.searchParams.get('listing');
  return {q,sku:['A','B'].includes(rawSku)?rawSku:'',listing:key(rawListing)?rawListing:null};
}
function updateAddress(params,{push=false}={}){
  const u=new URL(location.href);
  for(const [k,v] of Object.entries(params)){if(v)u.searchParams.set(k,v);else u.searchParams.delete(k);}
  history[push?'pushState':'replaceState'](null,'',u.pathname+u.search+u.hash);
}
function rowHead(value){
  const node=el('th',value);node.scope='row';node.setAttribute('role','rowheader');return node;
}
function cell(label,content,cls=''){
  const node=el('td','',cls);node.setAttribute('role','cell');
  if(label){const cap=el('span',label,'mobile-label');cap.setAttribute('aria-hidden','true');node.append(cap);}
  node.append(content);return node;
}
function listingAnchor(item){
  const a=el('a','查看详情','text-action');const u=new URL(location.href);u.searchParams.set('listing',item.id);a.href=u.pathname+u.search+u.hash;
  a.setAttribute('aria-label','查看 '+item.codename+' 详情');
  a.addEventListener('click',event=>{
    if(event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    event.preventDefault();restoreFocus=a;updateAddress({listing:item.id},{push:true});void showListing(item.id);
  });
  return a;
}
function comparisonControls(){
  const count=compareSelection.size;
  $('compare-actions').hidden=!count;
  $('show-comparison').disabled=count!==2;
  notice('compare-selection',count===2?'已选两项挂牌。':count===1?'已选一项，再选择一项挂牌。':'');
  for(const input of $('listing-grid').querySelectorAll('[data-compare]')){
    input.checked=compareSelection.has(input.dataset.compare);
    input.disabled=count===2&&!input.checked;
  }
}
function closeComparison({focus=false}={}){
  compareEpoch++;
  $('listing-comparison').hidden=true;$('compare-grid').replaceChildren();notice('compare-state');
  if(focus&&!$('show-comparison').disabled)$('show-comparison').focus();
}
async function showComparison(){
  if(compareSelection.size!==2)return;
  const seq=++compareEpoch,chosen=[...compareSelection.values()];
  $('listing-comparison').hidden=false;$('compare-grid').replaceChildren();notice('compare-state','正在核对两项挂牌…');
  $('compare-title').focus();
  const entries=await Promise.allSettled(chosen.map(async selected=>{
    const out=await catalogJson('/storefront/api/listings/'+encodeURIComponent(selected.id));
    const item=readListing(out.listing);
    if(item.id!==selected.id)throw Error('Another listing');
    return item;
  }));
  if(seq!==compareEpoch)return;
  const count=entries.filter(e=>e.status==='fulfilled').length;
  $('compare-grid').replaceChildren(...entries.map((result,i)=>{
    const item=result.status==='fulfilled'?result.value:null;
    const card=el('article');card.append(el('h3',item?.codename??chosen[i].codename));
    if(!item){card.append(el('p','当前无法核对这条挂牌。','line-status'));return card;}
    const record=el('dl','','facts');facts(record,[['挂牌价格',fmt(item.priceMinor)],['授权 SKU','SKU '+item.sku],['授权披露',item.disclosure]]);
    card.append(record,listingAnchor(item));return card;
  }));
  notice('compare-state',count===2?'已核对两项挂牌的公开信息。':'有挂牌已变化或暂时无法读取。未显示未经重新核对的条款。',count===2?'':'error');
}
function listingRow(item){
  const node=el('tr','','listing-row');node.dataset.listingId=item.id;node.setAttribute('role','row');
  const group=el('div','','listing-actions');
  const label=el('label','','compare-choice'),toggle=el('input');toggle.type='checkbox';toggle.dataset.compare=item.id;
  toggle.setAttribute('aria-label','对照 '+item.codename);label.append(toggle,el('span','对照'));
  toggle.addEventListener('change',()=>{
    if(toggle.checked&&compareSelection.size<2)compareSelection.set(item.id,{id:item.id,codename:item.codename});
    else compareSelection.delete(item.id);
    closeComparison();comparisonControls();
  });
  group.append(label,listingAnchor(item));
  node.append(rowHead(item.codename),cell('授权 SKU','SKU '+item.sku),cell('挂牌价格',fmt(item.priceMinor),'price'),
    cell('授权披露',item.disclosure,'disclosure'),cell('',group));return node;
}
async function listCatalog(append=false){
  if(append&&!more)return;
  const id=++searchEpoch;catalogAbort?.abort();catalogAbort=new AbortController();
  const {q,sku}=address();const page=append?more:null;
  if(!append){$('listing-grid').replaceChildren();$('listing-table').hidden=true;seen.clear();catalogTotal=0;}
  $('listing-grid').setAttribute('aria-busy','true');
  more=null;$('catalog-next').hidden=true;notice('catalog-state',append?'正在读取更多挂牌…':'正在读取挂牌目录…');
  const qs=new URLSearchParams({limit:'12'});if(q)qs.set('q',q);if(sku)qs.set('sku',sku);if(page)qs.set('cursor',page);
  try{
    const out=await catalogJson('/storefront/api/listings?'+qs,{signal:catalogAbort.signal});
    if(id!==searchEpoch)return;
    if(!Array.isArray(out?.listings)||out.listings.length>12||!cursor(out.nextCursor)||out.nextCursor===page&&page!==null)
      throw Error('目录回执不可核对。');
    for(const item of out.listings.map(readListing))if(!seen.has(item.id)&&(!sku||sku===item.sku)){
      seen.add(item.id);$('listing-grid').append(listingRow(item));catalogTotal++;
    }
    more=out.nextCursor;$('catalog-next').hidden=!more;$('listing-table').hidden=!catalogTotal;
    comparisonControls();
    notice('catalog-state',catalogTotal?`已显示 ${catalogTotal} 条挂牌。`:more?'本页没有匹配的挂牌，可继续加载。':q||sku?
      '没有符合条件的公开挂牌。可以清除筛选或换个代号。':'当前没有公开挂牌。可以稍后重新搜索，或查看已有订单。');
  }catch(e){
    if(id!==searchEpoch)return;
    if(append&&e.status!==422){more=page;$('catalog-next').hidden=false;}
    notice('catalog-state',e.status===404?'此环境未开放公开挂牌目录。可向环境管理员确认开放范围。':e.status===422?
      '筛选或分页已变化，请重新搜索。':'暂时无法读取目录。筛选条件已保留，可重新搜索。','error');
  }finally{if(id===searchEpoch)$('listing-grid').removeAttribute('aria-busy');}
}

function clearClip(){
  clipEpoch++;$('clip-image').hidden=true;$('clip-image').removeAttribute('src');$('load-clip').hidden=true;$('load-clip').disabled=false;
  $('load-clip').textContent='播放公开预告';
  notice('clip-state','');
}
function canBuy(){return !!actor&&roles.has(actor.role);}
function checkoutStatus(message=null,kind=''){
  $('login-to-buy').hidden=!!actor||!activeListing;
  $('lock-form').hidden=!canBuy()||!activeListing;
  $('lock-submit').disabled=lockBusy||!canBuy()||!activeListing||!$('lock-accept').checked||!$('buyer-proof').value.trim();
  $('close-listing').disabled=lockBusy;
  $('cancel-listing').disabled=lockBusy||!!lockRequest;
  $('buyer-proof').readOnly=!!lockRequest;$('lock-accept').disabled=!!lockRequest||lockBusy;
  if(message!==null)notice('checkout-gate',message,kind);
  else if(!canBuy())notice('checkout-gate',actor?'当前身份不能代表买方锁单。':'请先验证买家身份。');
  else if(activeListing)notice('checkout-gate','确认将锁定报价与挂牌修订，不会发起付款。');
}
function clearLockForm(){
  lockRequest=null;$('lock-form').reset();$('lock-submit').textContent='确认锁单（不付款）';
  checkoutStatus('');
}
async function showListing(id){
  if(!key(id)||lockBusy||lockRequest)return;
  const tick=++detailsEpoch;
  activeSelection=id;activeListing=null;clearClip();clearLockForm();$('listing-body').hidden=true;
  $('listing-title').textContent='挂牌详情';notice('listing-state','正在核对挂牌…');
  if(!detail.open)detail.showModal();
  try{
    const out=await catalogJson('/storefront/api/listings/'+encodeURIComponent(id));
    if(tick!==detailsEpoch||!detail.open)return;
    const item=readListing(out.listing);if(item.id!==id)throw Error('挂牌不匹配。');
    activeListing=item;$('listing-title').textContent=item.codename;$('listing-body').hidden=false;
    facts($('listing-facts'),[['挂牌价格',fmt(item.priceMinor)],['授权 SKU','SKU '+item.sku],['授权披露',item.disclosure],['挂牌修订',item.revision]]);
    notice('listing-state','当前可查看。锁单前会重新核对资格与条款。');
    notice('clip-state','只播放经许可公开的预告；部分挂牌没有可公开预告。');$('load-clip').hidden=false;
    checkoutStatus();
  }catch(e){if(tick===detailsEpoch)notice('listing-state',e.status===404?'此挂牌已不可公开查看。可返回目录查看其他挂牌。':
    '暂时无法核对挂牌。可返回目录后重试。','error');}
}
function closeListing({keepAddress=false,force=false}={}){
  if((lockBusy||lockRequest)&&!force){checkoutStatus('锁单回执未确认。请在本页使用同一个请求重试。','error');return;}
  detailsEpoch++;activeListing=null;activeSelection=null;clearClip();clearLockForm();
  if(detail.open)detail.close();if(!keepAddress)updateAddress({listing:null});
  if(restoreFocus?.isConnected)restoreFocus.focus();restoreFocus=null;
}
function allowedApng(b){
  if(b.length<63||![137,80,78,71,13,10,26,10].every((x,i)=>b[i]===x))return false;
  const view=new DataView(b.buffer,b.byteOffset,b.byteLength);
  if(view.getUint32(8)!==13||String.fromCharCode(...b.subarray(12,16))!=='IHDR'||
    view.getUint32(16)<1||view.getUint32(16)>1280||view.getUint32(20)<1||view.getUint32(20)>1280)return false;
  let declared=0,frames=0,hasPixels=false;
  for(let i=8;i+12<=b.length;){
    const len=view.getUint32(i),name=String.fromCharCode(...b.subarray(i+4,i+8));
    const end=i+12+len;if(end>b.length)return false;
    if(name==='acTL'){
      if(len!==8||hasPixels||declared)return false;
      declared=view.getUint32(i+8);if(declared<2||declared>180)return false;
    }
    if(name==='fcTL'){if(!declared||len!==26||++frames>declared)return false;}
    if(name==='IDAT')hasPixels=true;
    if(name==='IEND')return len===0&&end===b.length&&hasPixels&&declared>1&&frames===declared;
    i=end;
  }return false;
}
async function playClip(){
  if(!activeListing||$('load-clip').disabled)return;
  const id=activeListing.id,seq=++clipEpoch;$('load-clip').disabled=true;notice('clip-state','正在核对预告公开权限…');
  try{
    const qs=new URLSearchParams({listingId:id});
    const r=await fetch('/commercial/preview/clip?'+qs,{method:'GET',mode:'same-origin',credentials:'omit',redirect:'error',
      cache:'no-store',headers:{Accept:'image/apng'},signal:AbortSignal.timeout(12000)});
    if(seq!==clipEpoch)return;
    if(r.status===404||r.status===403){$('clip-image').hidden=true;$('clip-image').removeAttribute('src');
      $('load-clip').textContent='播放公开预告';notice('clip-state','这条挂牌没有可公开播放的预告。');return;}
    if(!r.ok||r.headers.get('content-type')!=='image/apng'||!r.body)throw Error('No validated APNG');
    const reader=r.body.getReader(),parts=[];let length=0;
    while(true){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;
      if(length>9*1024*1024){await reader.cancel();throw Error('APNG too large');}parts.push(value);}
    const bytes=new Uint8Array(length);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
    if(!allowedApng(bytes))throw Error('Invalid APNG');
    if(seq!==clipEpoch)return;
    const image=$('clip-image');image.removeAttribute('src');image.src='data:image/apng;base64,'+encodeBase64(bytes);
    await image.decode();if(seq!==clipEpoch)return;
    image.hidden=false;
    $('load-clip').textContent='重播公开预告';notice('clip-state','已载入获准公开的预告。');
  }catch{if(seq===clipEpoch){$('clip-image').hidden=true;$('clip-image').removeAttribute('src');notice('clip-state','预告没有通过核对，未播放。','error');}}
  finally{if(seq===clipEpoch)$('load-clip').disabled=false;}
}

function blankOrders(){
  ordersEpoch++;purchaseEpoch++;lookupId=null;ordersMore=null;orderCount=0;seenOrders.clear();
  currentPurchase=null;if(orderReview.open)closeOrderStep({force:true});
  $('order-grid').replaceChildren();$('order-pages').replaceChildren();$('order-table').hidden=true;
  $('order-next-actions').replaceChildren();$('order-detail').hidden=true;notice('order-state');
}
function removeSession(){
  identityEpoch++;token='';actor=null;blankOrders();
  try{sessionStorage.removeItem(SESSION);}catch{/* browser blocked storage */}
  $('verified-account').hidden=true;$('sign-in').hidden=false;$('buyer-token').value='';
  lockRequest=null;checkoutStatus();
}
async function signIn(value,{restore=false}={}){
  if(connecting||lockBusy)return;
  const supplied=value.trim();if(!isToken(supplied)){if(!restore)notice('order-state','请输入有效的租户令牌。','error');return;}
  connecting=true;$('sign-in-submit').disabled=true;$('buyer-token').value='';notice('order-state','正在验证身份…');
  const attempt=++identityEpoch;
  try{
    const result=await api.query('account.me',{},supplied);
    if(attempt!==identityEpoch)return;
    const who=result.actor??result.account??result;
    if(!isRecord(who)||!clean(who.tenantId)||!clean(who.userId)||!clean(who.role))throw Error('未收到可核验身份。');
    blankOrders();token=supplied;actor={tenantId:clean(who.tenantId),userId:clean(who.userId),role:clean(who.role)};
    try{if(token.startsWith('gft_'))sessionStorage.removeItem(SESSION);
      else sessionStorage.setItem(SESSION,token);
    }catch{/* current page still authenticated */}
    $('verified-account').hidden=false;$('sign-in').hidden=true;
    $('buyer-identity').textContent='已验证：'+actor.tenantId+(token.startsWith('gft_')?' · 刷新后需重新登录':'');
    $('refresh-orders').hidden=!canBuy();checkoutStatus();
    if(!canBuy()){notice('order-state','该身份可以浏览公开挂牌，但不是获准的买家角色。');return;}
    const back=signThenOpen;signThenOpen=null;
    if(back){updateAddress({listing:back},{push:true});void showListing(back);}
    await listOrders();
  }catch(e){
    if(attempt!==identityEpoch)return;
    if(e.status===401)removeSession();
    notice('order-state',e.status===401?'令牌无效或已过期。':'暂时无法确认身份，请重试。','error');
  }finally{connecting=false;$('sign-in-submit').disabled=false;}
}
function orderRow(o){
  const a=el('tr','','order-row');a.setAttribute('role','row');
  const b=el('button','查看进度','text-action');b.type='button';b.setAttribute('aria-label','查看 '+o.codename+' 的订单进度');
  b.addEventListener('click',()=>void viewPurchase(o.id));
  a.append(rowHead(o.codename),cell('订单状态',phases[o.state]),cell('冻结价格',fmt(o.priceMinor),'price'),cell('',b));return a;
}
async function listOrders(append=false){
  if(!canBuy()||append&&!ordersMore)return;
  const select=++ordersEpoch,identity=identityEpoch;const saved=append?ordersMore:null;
  ordersMore=null;
  $('order-pages').replaceChildren();
  if(!append){$('order-grid').replaceChildren();$('order-table').hidden=true;orderCount=0;seenOrders.clear();}
  $('refresh-orders').disabled=true;notice('order-state',append?'正在读取更多订单…':'正在读取订单…');
  try{
    const out=await api.query('storefront.purchases',{limit:12,...saved?{cursor:saved}:{}},token);
    if(select!==ordersEpoch||identity!==identityEpoch)return;
    if(!Array.isArray(out?.purchases)||out.purchases.length>12||!cursor(out.nextCursor)||out.nextCursor===saved&&saved!==null)
      throw Error('订单列表回执不可核对。');
    for(const purchase of out.purchases.map(readPurchase))if(!seenOrders.has(purchase.id)){
      seenOrders.add(purchase.id);orderCount++;$('order-grid').append(orderRow(purchase));
    }
    ordersMore=out.nextCursor;$('order-table').hidden=!orderCount;
    if(ordersMore){const b=el('button','读取更多订单','button plain');b.type='button';b.id='order-more';
      b.addEventListener('click',()=>void listOrders(true));$('order-pages').append(b);}
    notice('order-state',orderCount?`已显示 ${orderCount} 项订单。`:'当前身份没有可查看的订单。可以返回挂牌目录。');
  }catch(e){
    if(select!==ordersEpoch||identity!==identityEpoch)return;
    if(e.status===401){removeSession();notice('order-state','请重新验证身份后查看订单。','error');}
    else notice('order-state',e.status===403?'此环境未开放订单查询，或当前身份没有查看权限。':'暂未读取到订单。可用「刷新订单」重试。','error');
  }finally{if(select===ordersEpoch)$('refresh-orders').disabled=false;}
}
async function viewPurchase(id){
  if(!canBuy()||!key(id))return;
  const epoch=++purchaseEpoch,identity=identityEpoch;
  lookupId=id;currentPurchase=null;$('order-next-actions').replaceChildren();notice('order-state','正在核对订单进度…');
  try{
    const out=await api.query('storefront.purchase',{orderId:id},token);
    if(epoch!==purchaseEpoch||identity!==identityEpoch)return;
    const o=readPurchase(out.purchase);if(o.id!==id)throw Error('订单不匹配。');
    renderPurchase(o);
    notice('order-state','订单状态已核对。','good');$('order-detail-title').focus({preventScroll:true});
  }catch(e){
    if(epoch!==purchaseEpoch||identity!==identityEpoch)return;
    $('order-detail').hidden=true;
    if(e.status===401)removeSession();
    notice('order-state',e.status===404?'没有找到当前身份可查看的订单。':'未能确认订单进度。','error');
  }
}
const confirmation=x=>x===true?'已确认':x===false?'未确认':'待核对';
function renderPurchase(o){
  currentPurchase=o;lookupId=o.id;
  $('order-detail').hidden=false;$('order-detail-title').textContent=o.codename+' · 订单进度';
  $('order-detail-copy').textContent=o.state==='HELD'?'报价和授权条款已锁定。锁单不等于支付或交割。':phases[o.state]+'。';
  facts($('order-detail-facts'),[['状态',phases[o.state]],['冻结价格',fmt(o.priceMinor)],['合同',contracts[o.contractStatus]],
    ['款项',payments[o.paymentStatus]],['项目权属',ownership[o.ownershipStatus]],['争议',o.disputeOpen?'有待处理争议':'无待处理争议'],
    ['买方交割确认',confirmation(o.buyerConfirmed)],['卖方交割确认',confirmation(o.sellerConfirmed)],
    ['锁定时间',asDate(o.lockedAt)],['订单编号',o.id]]);
  $('order-next-actions').replaceChildren(...Object.entries(orderSteps).filter(([,spec])=>canBuy()&&o[spec.gate]===true)
    .map(([action,spec],i)=>{
      const btn=el('button',spec.label,i===0?'button dark':'button plain');btn.type='button';btn.dataset.orderAction=action;
      btn.addEventListener('click',()=>openOrderStep(action,btn));return btn;
    }));
}
function openOrderStep(action,button){
  const spec=orderSteps[action],o=currentPurchase;
  if(!canBuy()||!o||o[spec?.gate]!==true||orderStep||stepBusy)return;
  orderStep={action,order:o,identity:identityEpoch,pending:null};stepFocus=button;
  $('order-step-form').reset();$('contract-field').hidden=!spec.proof;$('contract-ref').required=!!spec.proof;$('contract-ref').readOnly=false;
  $('order-review-title').textContent=spec.label;$('order-step-explainer').textContent=spec.explain;
  $('order-step-submit').textContent=spec.submit;$('order-step-submit').disabled=false;
  $('close-order-review').disabled=false;$('cancel-order-review').disabled=false;
  facts($('order-review-facts'),[['订单',o.codename],['订单编号',o.id],['冻结价格',fmt(o.priceMinor)],['订单修订',o.revision]]);
  notice('order-review-state');orderReview.showModal();
}
function closeOrderStep({force=false}={}){
  if(!force&&(stepBusy||orderStep?.pending)){
    notice('order-review-state','回执未确认。请在此处使用同一个请求重试。','error');return;
  }
  orderStep=null;stepBusy=false;
  $('order-step-form').reset();$('contract-ref').readOnly=false;
  if(orderReview.open)orderReview.close();
  if(stepFocus?.isConnected)stepFocus.focus();stepFocus=null;
}
async function submitOrderStep(){
  const s=orderStep;
  if(!s||stepBusy||!canBuy()||s.identity!==identityEpoch)return;
  const spec=orderSteps[s.action],ref=$('contract-ref').value.trim();
  if(spec.proof&&!evidenceRef(ref)){notice('order-review-state','请填写有效的已生效合同凭据编号。','error');return;}
  if(!s.pending)s.pending={key:makeKey(),body:{orderId:s.order.id,revision:s.order.revision,...(spec.proof?{evidenceRef:ref}:{})}};
  stepBusy=true;$('contract-ref').readOnly=true;$('order-step-submit').disabled=true;$('cancel-order-review').disabled=true;
  $('close-order-review').disabled=true;notice('order-review-state','正在核对订单修订和权限…');
  try{
    const receipt=await api.query('storefront.'+s.action,s.pending.body,token,s.pending.key);
    if(orderStep!==s||s.identity!==identityEpoch)return;
    const purchase=readPurchase(receipt.purchase);
    if(purchase.id!==s.order.id||purchase.listingId!==s.order.listingId||purchase.revision<s.order.revision||!spec.confirmed(purchase))
      throw Error('Unconfirmed order transition');
    closeOrderStep({force:true});renderPurchase(purchase);
    $('order-detail-title').focus({preventScroll:true});notice('order-state',spec.done,'good');
  }catch(e){
    if(orderStep!==s||s.identity!==identityEpoch)return;
    if(e.status===401){removeSession();notice('order-state','买方身份已失效，请重新验证。','error');return;}
    if(keepCommand(e)||e.status===undefined){
      $('order-step-submit').textContent='使用同一请求重试';
      notice('order-review-state','这次没有收到可核对的回执。请在这里重试同一个请求。','error');
    }else{
      s.pending=null;$('order-step-submit').textContent=spec.submit;
      if(e.status===409||e.status===404){
        closeOrderStep({force:true});await viewPurchase(s.order.id);
        notice('order-state','订单已变化。请核对最新状态再决定是否提交。','error');
      }else notice('order-review-state',spec.proof&&e.status===403?'服务端未核实当前订单的合同凭据。':e.message||'操作未获确认。','error');
    }
  }finally{
    if(orderStep===s){stepBusy=false;$('order-step-submit').disabled=false;$('contract-ref').readOnly=!!s.pending;
      $('cancel-order-review').disabled=!!s.pending;$('close-order-review').disabled=!!s.pending;}
  }
}
async function lockOrder(){
  if(!activeListing||!canBuy()||lockBusy||!$('lock-accept').checked)return;
  const reference=$('buyer-proof').value.trim();
  if(!evidenceRef(reference)){checkoutStatus('请填写不超过 160 个字符的有效凭据编号。','error');return;}
  const identity=identityEpoch,wanted=activeListing.id;
  const pending=lockRequest??{body:{listingId:wanted,revision:activeListing.revision,evidenceRef:reference},id:makeKey()};
  lockRequest=pending;lockBusy=true;$('lock-submit').textContent='正在请求锁单…';checkoutStatus('正在核对资格和挂牌修订…');
  try{
    const out=await api.query('storefront.lock',pending.body,token,pending.id);
    if(identity!==identityEpoch)return;
    const order=readPurchase(out?.purchase);
    if(order.listingId!==wanted||order.state!=='HELD')throw Error('Unconfirmed order receipt');
    if(compareSelection.delete(wanted)){closeComparison();comparisonControls();}
    lockRequest=null;lockBusy=false;closeListing({force:true});
    $('market-orders').scrollIntoView();await listOrders();await viewPurchase(order.id);void listCatalog();
  }catch(e){
    if(identity!==identityEpoch)return;
    if(e.status===401){removeSession();checkoutStatus('买家身份已失效，请重新验证。','error');return;}
    if(keepCommand(e)||e.status===undefined){
      $('lock-submit').textContent='使用同一请求重试';checkoutStatus('这次锁单没有收到确认。请在本页重试同一个请求，不要另起交易。','error');
    }else{
      lockRequest=null;$('lock-submit').textContent='确认锁单（不付款）';
      if(e.status===409){
        lockBusy=false;
        await showListing(wanted);checkoutStatus('挂牌或资格已变化。请重新核对当前状态。','error');
        if(!activeListing)notice('listing-state','挂牌已变化且不再可锁定。请到订单页核对。','error');
      }else checkoutStatus(['BUYER_INELIGIBLE','MARKET_EVIDENCE_REQUIRED'].includes(e.code)?
        '买方资格或授权披露未获确认。请核对凭据编号和挂牌，当前未锁单。':e.message||'锁单未获确认。','error');
    }
  }finally{
    lockBusy=false;$('close-listing').disabled=false;$('cancel-listing').disabled=!!lockRequest;
    if(activeListing)$('lock-submit').disabled=!canBuy()||!$('lock-accept').checked||!$('buyer-proof').value.trim();
  }
}

$('market-search').addEventListener('submit',e=>{e.preventDefault();
  updateAddress({q:safeText($('search-query').value,80).trim(),sku:$('search-sku').value},{push:true});void listCatalog();});
$('clear-search').addEventListener('click',()=>{$('search-query').value='';$('search-sku').value='';updateAddress({q:null,sku:null},{push:true});void listCatalog();});
$('catalog-next').addEventListener('click',()=>void listCatalog(true));
$('show-comparison').addEventListener('click',()=>void showComparison());
$('close-comparison').addEventListener('click',()=>closeComparison({focus:true}));
$('clear-comparison').addEventListener('click',()=>{compareSelection.clear();closeComparison();comparisonControls();$('search-query').focus();});
$('close-listing').addEventListener('click',()=>closeListing());detail.addEventListener('cancel',event=>{event.preventDefault();closeListing();});
$('cancel-listing').addEventListener('click',()=>closeListing());
$('load-clip').addEventListener('click',()=>void playClip());
$('jump-to-lock').addEventListener('click',()=>{$('checkout-title').focus({preventScroll:true});$('checkout-title').scrollIntoView({block:'start'});});
$('login-to-buy').addEventListener('click',()=>{signThenOpen=activeSelection;closeListing();$('market-orders').scrollIntoView();$('buyer-token').focus({preventScroll:true});});
$('sign-in-form').addEventListener('submit',e=>{e.preventDefault();void signIn($('buyer-token').value);});
$('sign-out').addEventListener('click',()=>{removeSession();notice('order-state','已退出买家身份。');$('buyer-token').focus();});
$('refresh-orders').addEventListener('click',async()=>{await listOrders();if(lookupId)await viewPurchase(lookupId);});
$('close-order').addEventListener('click',()=>{purchaseEpoch++;lookupId=null;currentPurchase=null;$('order-detail').hidden=true;$('refresh-orders').focus();});
$('order-step-form').addEventListener('submit',e=>{e.preventDefault();void submitOrderStep();});
$('close-order-review').addEventListener('click',()=>closeOrderStep());
$('cancel-order-review').addEventListener('click',()=>closeOrderStep());
orderReview.addEventListener('cancel',e=>{e.preventDefault();closeOrderStep();});
$('lock-form').addEventListener('submit',e=>{e.preventDefault();void lockOrder();});
for(const name of ['buyer-proof','lock-accept'])$(name).addEventListener('input',()=>checkoutStatus());

function loadAddress(){
  const p=address();
  if((lockBusy||lockRequest)&&p.listing!==activeSelection)updateAddress({listing:activeSelection});
  $('search-query').value=p.q;$('search-sku').value=p.sku;void listCatalog();
  if(p.listing&&p.listing!==activeSelection)void showListing(p.listing);
  else if(!p.listing&&detail.open){
    if(lockRequest||lockBusy)updateAddress({listing:activeSelection});
    else closeListing({keepAddress:true});
  }
}
function setTheme(value){
  const dark=value==='dark';document.documentElement.dataset.theme=dark?'dark':'light';
  $('storefront-theme').setAttribute('aria-pressed',String(dark));
}
try{setTheme(localStorage.getItem(THEME));}catch{setTheme('light');}
$('storefront-theme').addEventListener('click',()=>{
  const mode=document.documentElement.dataset.theme==='dark'?'light':'dark';setTheme(mode);
  try{localStorage.setItem(THEME,mode);}catch{/* theme remains changed for current page */}
});
function markSection(){
  const active=location.hash==='#market-orders'?location.hash:'#market-catalog';
  for(const a of document.querySelectorAll('.mast nav a[href^="#"]')){
    if(a.hash===active)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange',markSection);markSection();
window.addEventListener('popstate',loadAddress);
loadAddress();
try{const restored=sessionStorage.getItem(SESSION);
  if(restored?.startsWith('gft_'))sessionStorage.removeItem(SESSION);
  else if(restored)void signIn(restored,{restore:true});
}catch{/* anonymous mode */}
