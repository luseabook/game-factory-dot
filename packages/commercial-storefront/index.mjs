// Anonymous reads project live metadata; buyer steps use only the existing market authority.
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {handle as handleMarket,verifyLiveListing} from '../commercial-market/index.mjs';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const safeId=value=>typeof value==='string'&&UUID.test(value);
const tenantKey=value=>typeof value==='string'&&value.length>=1&&value.length<=128&&!/[\p{Cc}\p{Cf}]/u.test(value);
const safeName=value=>typeof value==='string'&&value.trim()===value&&value.length>=1&&value.length<=60
  &&/^[\p{L}\p{M}\p{N}\p{Zs}_.·—–-]+$/u.test(value)&&/[\p{L}\p{N}]/u.test(value);
const positiveMinor=value=>Number.isSafeInteger(value)&&value>0&&value<=1_000_000_000_000;
const positiveRev=value=>Number.isSafeInteger(value)&&value>0;
const evidenceRef=value=>typeof value==='string'&&value.length>=1&&value.length<=160&&value.trim()===value&&!/[\p{Cc}\p{Cf}]/u.test(value);
const safeTerms=terms=>terms&&['A','B'].includes(terms.sku)&&terms.currency==='CNY'&&positiveMinor(terms.priceMinor);
const safeJson=body=>{try{return JSON.parse(body);}catch{return null;}};
const publicMissing=ctx=>ctx.fail('NOT_FOUND','未找到可公开展示的挂牌。',404);
const purchaseMissing=ctx=>ctx.fail('NOT_FOUND','未找到购买记录。',404);

export function install(db){
  db.exec(`
    CREATE INDEX IF NOT EXISTS storefront_live_id ON market_listings(id) WHERE state='ACTIVE';
    CREATE INDEX IF NOT EXISTS storefront_orders_buyer_id ON market_orders(buyer_id,id);
    CREATE INDEX IF NOT EXISTS storefront_lock_subject ON market_audit(order_id,tenant_id,actor_id,listing_id)
      WHERE type='ORDER_LOCKED';
  `);
}

function publicGate(ctx){
  if(ctx.storefrontEnabled!==true||ctx.market?.enabled!==true||typeof ctx.verifyStorefrontListing!=='function')publicMissing(ctx);
}

function paramsRecord(value){
  if(value instanceof URLSearchParams){
    const pairs=[...value];
    if(new Set(pairs.map(pair=>pair[0])).size!==pairs.length)return null;
    return Object.fromEntries(pairs);
  }
  if(!value||typeof value!=='object'||Array.isArray(value)||![null,Object.prototype].includes(Object.getPrototypeOf(value)))return null;
  const keys=Reflect.ownKeys(value);
  if(keys.some(key=>typeof key!=='string'||!Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(value,key),'value')))return null;
  return value;
}
const cursorKey=randomBytes(32);
const CURSOR_IV_BYTES=12,CURSOR_TAG_BYTES=16;
const MAX_PUBLIC_WINDOW=250;
function cursorFilter(filter){return Buffer.from(JSON.stringify(filter),'utf8');}
function sealCursor(id,filter){
  const iv=randomBytes(CURSOR_IV_BYTES),cipher=createCipheriv('aes-256-gcm',cursorKey,iv);
  cipher.setAAD(filter);
  const encrypted=Buffer.concat([cipher.update(id,'ascii'),cipher.final()]);
  return 'v1.'+Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}
function openCursor(cursor,filter){
  if(typeof cursor!=='string'||!/^v1\.[A-Za-z0-9_-]{86}$/.test(cursor))return null;
  const bytes=Buffer.from(cursor.slice(3),'base64url');
  if(bytes.length!==64||bytes.toString('base64url')!==cursor.slice(3))return null;
  try{
    const decrypt=createDecipheriv('aes-256-gcm',cursorKey,bytes.subarray(0,CURSOR_IV_BYTES));
    decrypt.setAAD(filter);
    decrypt.setAuthTag(bytes.subarray(CURSOR_IV_BYTES,CURSOR_IV_BYTES+CURSOR_TAG_BYTES));
    const id=Buffer.concat([decrypt.update(bytes.subarray(CURSOR_IV_BYTES+CURSOR_TAG_BYTES)),decrypt.final()]).toString('ascii');
    return safeId(id)?id:null;
  }catch{return null;}
}
function pageParams(ctx,raw,mode){
  const data=paramsRecord(raw),allowed=mode==='public'?['limit','cursor','q','sku']:['limit','cursor','listingId'];
  const bad=()=>ctx.fail('BAD_INPUT','分页或筛选参数无效。',422);
  if(!data||Reflect.ownKeys(data).some(key=>!allowed.includes(key)))bad();
  const rawLimit=data.limit;
  const limit=rawLimit===undefined?20:typeof rawLimit==='string'&&/^[1-9][0-9]?$/.test(rawLimit)?Number(rawLimit):rawLimit;
  if(!Number.isSafeInteger(limit)||limit<1||limit>50)bad();
  const cursor=data.cursor;
  const position=(scope)=>{
    const filter=cursorFilter(scope);
    if(cursor===undefined||cursor===null)return {after:'',filter};
    const id=openCursor(cursor,filter);
    if(id===null)bad();
    return {after:id,filter};
  };
  if(mode==='buyer'){
    if(data.listingId!==undefined&&!safeId(data.listingId))bad();
    const listingId=data.listingId??null;
    return {limit,listingId,...position([mode,ctx.actor.tenantId,ctx.actor.userId,listingId])};
  }
  const query=data.q??'';
  if(typeof query!=='string'||query.length>80||/[\p{Cc}\p{Cf}]/u.test(query)||
    data.sku!==undefined&&!['A','B'].includes(data.sku))bad();
  const q=query.trim().normalize('NFKC').toLowerCase(),sku=data.sku??null;
  return {limit,q,sku,...position([mode,q,sku])};
}
function readPublicRow(ctx,row,q='',sku=null){
  const listing=safeJson(row.body),terms=listing?.terms;
  if(!listing||listing.id!==row.id||listing.state!=='ACTIVE'||listing.orderId!==null||listing.revision!==row.revision||
    !positiveRev(row.revision)||!safeId(row.id)||!safeTerms(terms)||!safeName(terms.codename)||terms.sellerTenantId!==row.seller_id||
    terms.rootId!==row.root_id||!Number.isSafeInteger(terms.fullProjectGrants)||terms.fullProjectGrants<0)return null;
  const name=terms.codename.normalize('NFKC').toLowerCase();
  if(sku&&terms.sku!==sku||q&&!name.includes(q)&&terms.sku.toLowerCase()!==q)return null;
  Object.freeze(terms);Object.freeze(listing);
  let publiclyApproved=false;
  try{publiclyApproved=ctx.verifyStorefrontListing({listing,terms})===true;}catch{return null;}
  if(!publiclyApproved||!verifyLiveListing(ctx,listing))return null;
  return {id:row.id,revision:row.revision,codename:terms.codename,sku:terms.sku,currency:terms.currency,
    priceMinor:terms.priceMinor,state:'ACTIVE',
    disclosure:terms.fullProjectGrants>0?'存在过完整工程授权':'授权历史等锁单时核验'};
}
function collectPage(rows,windowSize,limit,project,key,filter){
  const items=[];
  let scanned=0,lastId=null;
  while(scanned<rows.length&&scanned<windowSize){
    const row=rows[scanned];
    const value=project(row);
    if(value!==null&&items.length===limit)break;
    scanned++;lastId=row.id;
    if(value!==null)items.push(value);
  }
  // The continuation can point past a filtered/private row without disclosing its ID.
  // It does not claim the next page has visible results.
  return {[key]:items,nextCursor:scanned<rows.length&&safeId(lastId)?sealCursor(lastId,filter):null};
}

/** Public and read-only. Host should call inside a read snapshot and apply anonymous route limits. */
export function listPublicListings(ctx,params={}){
  publicGate(ctx);
  const {limit,after,q,sku,filter}=pageParams(ctx,params,'public');
  const windowSize=Math.min(MAX_PUBLIC_WINDOW,Math.max(25,limit*5));
  const statement=ctx.db.prepare("SELECT id,root_id,seller_id,state,revision,body FROM market_listings WHERE state='ACTIVE' AND id>? ORDER BY id LIMIT ?");
  return collectPage(statement.all(after,windowSize+1),windowSize,limit,row=>readPublicRow(ctx,row,q,sku),'listings',filter);
}

export function getPublicListing(ctx,id){
  publicGate(ctx);
  if(!safeId(id))publicMissing(ctx);
  const row=ctx.db.prepare("SELECT id,root_id,seller_id,state,revision,body FROM market_listings WHERE state='ACTIVE' AND id=?").get(id);
  const listing=row&&readPublicRow(ctx,row);
  if(!listing)publicMissing(ctx);
  return {listing};
}

const ownedOrderFilter=`
  o.buyer_id=? AND EXISTS (SELECT 1 FROM market_audit a
    WHERE a.type='ORDER_LOCKED' AND a.order_id=o.id AND a.listing_id=o.listing_id
      AND a.tenant_id=o.buyer_id AND a.actor_id=?)`;
const orderColumns='o.id,o.listing_id,o.seller_id,o.buyer_id,o.state,o.revision,o.body';
function paymentStatus(ctx,order,terms){
  const refundable=ctx.db.prepare("SELECT state FROM market_instructions WHERE order_id=? AND kind='REFUND'").get(order.id)?.state;
  const collect=ctx.db.prepare("SELECT state FROM market_instructions WHERE order_id=? AND kind='COLLECT'").get(order.id)?.state;
  if(refundable==='SUCCEEDED')return order.balance?.refunded===terms.priceMinor?'REFUNDED':'REFUND_UNKNOWN';
  if(['PENDING','UNKNOWN','NOT_ACCEPTED'].includes(refundable))return 'REFUND_'+refundable;
  if(collect==='SUCCEEDED')return order.balance?.received===terms.priceMinor?'RECEIVED':'UNKNOWN';
  if(['PENDING','UNKNOWN','NOT_ACCEPTED'].includes(collect))return collect;
  return !collect&&order.balance?.received===0&&order.balance?.refunded===0?'NOT_STARTED':'UNKNOWN';
}
function readPurchaseRow(ctx,row){
  const order=safeJson(row.body),manifest=order?.manifest,terms=manifest?.terms;
  if(!order||order.id!==row.id||order.state!==row.state||order.revision!==row.revision||
    order.buyerTenantId!==ctx.actor.tenantId||order.buyerTenantId!==row.buyer_id||order.sellerTenantId!==row.seller_id||
    order.listingId!==row.listing_id||manifest?.listingId!==row.listing_id||
    manifest.buyerTenantId!==row.buyer_id||manifest.sellerTenantId!==row.seller_id||
    !safeId(row.id)||!safeId(row.listing_id)||!positiveRev(row.revision)||
    !['HELD','MOVED','CLOSED_UNSOLD'].includes(row.state)||!safeTerms(terms)||
    !Number.isSafeInteger(manifest.lockedAt)||manifest.lockedAt<0||
    row.state==='MOVED'&&(!Number.isSafeInteger(order.transfer?.at)||!Number.isSafeInteger(order.contract?.confirmedAt)))return null;
  const contractStatus=Number.isSafeInteger(order.contract?.confirmedAt)&&order.contract.confirmedAt>=manifest.lockedAt?'EFFECTIVE':'PENDING';
  const ownershipStatus=row.state==='MOVED'?'TRANSFERRED':'NOT_TRANSFERRED';
  const payment=paymentStatus(ctx,order,terms);
  const confirmed=confirmation=>tenantKey(confirmation?.userId)&&Number.isSafeInteger(confirmation?.at)&&confirmation.at>=manifest.lockedAt;
  const buyerConfirmed=confirmed(order.confirmations?.buyer),sellerConfirmed=confirmed(order.confirmations?.seller);
  const open=row.state==='HELD'&&!order.cancellation&&!order.dispute;
  const canRecordContract=open&&!order.contract&&typeof ctx.market?.contractEvidence==='function';
  const canRequestPayment=open&&contractStatus==='EFFECTIVE'&&payment==='NOT_STARTED'&&
    evidenceRef(ctx.market?.providerId)&&typeof ctx.market?.verifyReceipt==='function';
  const canConfirmTransfer=open&&contractStatus==='EFFECTIVE'&&payment==='RECEIVED'&&
    order.balance?.refunded===0&&!order.confirmations?.buyer;
  return {id:row.id,listingId:row.listing_id,codename:safeName(terms.codename)?terms.codename:'已锁定挂牌',sku:terms.sku,currency:terms.currency,
    priceMinor:terms.priceMinor,state:row.state,revision:row.revision,lockedAt:manifest.lockedAt,
    contractStatus,paymentStatus:payment,ownershipStatus,disputeOpen:!!order.dispute,
    canRecordContract,canRequestPayment,canConfirmTransfer,buyerConfirmed,sellerConfirmed};
}

function requireOwnedPurchase(ctx,orderId){
  const {tenantId,userId}=ctx.actor;
  const row=ctx.db.prepare(`SELECT ${orderColumns} FROM market_orders o WHERE ${ownedOrderFilter} AND o.id=?`)
    .get(tenantId,userId,orderId);
  const purchase=row&&readPurchaseRow(ctx,row);
  if(!purchase)purchaseMissing(ctx);
  return purchase;
}

const buyerActions=new Map([
  ['storefront.record_contract',{action:'market.contract',flag:'canRecordContract',needsEvidence:true}],
  ['storefront.request_payment',{action:'market.payment',flag:'canRequestPayment',instruction:'COLLECT'}],
  ['storefront.confirm_transfer',{action:'market.confirm',flag:'canConfirmTransfer'}],
]);
function validActionBody(body,fields){
  const input=paramsRecord(body);
  return input&&Object.keys(input).length===fields.length&&fields.every(key=>Object.hasOwn(input,key))?input:null;
}
/** Strictly the initiating authorized buyer; supplier and audit records stay in their other APIs. */
export function handle(ctx,action,body={}){
  if(ctx.storefrontEnabled!==true||ctx.market?.enabled!==true)ctx.fail('STOREFRONT_DISABLED','商城展示未启用。',403);
  const actor=ctx.actor;
  if(!actor||!['owner','buyer'].includes(actor.role)||!tenantKey(actor.tenantId)||!tenantKey(actor.userId)){
    ctx.fail('FORBIDDEN','需要有权的买方身份。',403);
  }
  const args=[actor.tenantId,actor.userId];
  if(action==='storefront.purchases'){
    const {limit,after,listingId,filter}=pageParams(ctx,body,'buyer');
    const sqlFilter=listingId?' AND o.listing_id=?':'';
    const rows=ctx.db.prepare(`SELECT ${orderColumns} FROM market_orders o WHERE ${ownedOrderFilter}
      AND o.id>?${sqlFilter} ORDER BY o.id LIMIT ?`).all(...args,after,...(listingId?[listingId]:[]),limit+1);
    return collectPage(rows,limit,limit,row=>readPurchaseRow(ctx,row),'purchases',filter);
  }
  if(action==='storefront.purchase'){
    const input=paramsRecord(body),keys=input&&Object.keys(input);
    if(!keys||keys.length!==1||!['orderId','lockId'].includes(keys[0])||!safeId(input[keys[0]])){
      ctx.fail('BAD_INPUT','需要购买记录编号。',422);
    }
    return {purchase:requireOwnedPurchase(ctx,input[keys[0]])};
  }
  if(action==='storefront.lock'){
    const input=validActionBody(body,['listingId','revision','evidenceRef']);
    if(!input||!safeId(input.listingId)||!positiveRev(input.revision)||!evidenceRef(input.evidenceRef)){
      ctx.fail('BAD_INPUT','需要挂牌编号、当前修订及买方资格依据。',422);
    }
    // Host holds its standard transaction around public clearance, market lock and output projection.
    const {listing}=getPublicListing(ctx,input.listingId);
    if(listing.revision!==input.revision)ctx.fail('STALE_REVISION','请读取当前状态后重新提交。',409);
    const {order}=handleMarket(ctx,'market.lock',{listingId:input.listingId,revision:input.revision,evidenceRef:input.evidenceRef});
    return {purchase:requireOwnedPurchase(ctx,order.id)};
  }
  const step=buyerActions.get(action);
  if(step){
    const input=validActionBody(body,step.needsEvidence?['orderId','revision','evidenceRef']:['orderId','revision']);
    if(!input||!safeId(input.orderId)||!positiveRev(input.revision)||step.needsEvidence&&!evidenceRef(input.evidenceRef)){
      ctx.fail('BAD_INPUT','需要购买记录编号、当前修订和此步骤所需的依据。',422);
    }
    const purchase=requireOwnedPurchase(ctx,input.orderId);
    if(purchase.revision!==input.revision)ctx.fail('STALE_REVISION','请读取当前状态后重新提交。',409);
    if(!purchase[step.flag])ctx.fail('STOREFRONT_ACTION_UNAVAILABLE','当前购买阶段不允许这一步。',409);
    const exact={orderId:input.orderId,revision:input.revision};
    if(step.needsEvidence)exact.evidenceRef=input.evidenceRef;
    if(step.instruction)exact.kind=step.instruction;
    handleMarket(ctx,step.action,exact);
    return {purchase:requireOwnedPurchase(ctx,input.orderId)};
  }
  ctx.fail('NOT_FOUND','未知商城展示请求。',404);
}
