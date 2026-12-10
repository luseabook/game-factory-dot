import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

const origin='https://api.stripe.com';
const id=(t,prefix)=>typeof t==='string'&&t.length<=130&&new RegExp('^'+prefix+'_[A-Za-z0-9]+$').test(t);
const isRecord=o=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const safe=(s,max=90)=>typeof s==='string'&&s.length<=max&&/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(s);
const money=v=>Number.isSafeInteger(v)&&v>=1&&v<=99_999_999;
const currency=s=>typeof s==='string'&&/^[a-z]{3}$/.test(s);
const STRIPE_OBJECTS={COLLECT:{name:'payment_intent',prefix:'pi',collection:'payment_intents'},REFUND:{name:'refund',prefix:'re',collection:'refunds'},SELLER:{name:'transfer',prefix:'tr',collection:'transfers'}};
const relevantType=new Set(['payment_intent.succeeded','payment_intent.canceled','payment_intent.processing','payment_intent.payment_failed',
  'refund.created','refund.updated','refund.failed','transfer.created','transfer.updated','transfer.reversed']);
const metadataKeys={order:'gf_order_id',instruction:'gf_instruction_id',kind:'gf_instruction_kind'};
const mappedKind={payment_intent:'COLLECT',refund:'REFUND',transfer:'SELLER'};
const hexHash=value=>createHash('sha256').update(value).digest('hex');
const MAX_WEBHOOK=1024*1024;
export class PaymentProviderError extends Error {
  constructor(code,{status=null,disposition='NOT_SUBMITTED'}={}){
    super(code);this.name='PaymentProviderError';this.code=code;this.status=status;this.disposition=disposition;
  }
}
const stop=(code,options)=>{throw new PaymentProviderError(code,options);};
function requireInstruction(expected,kind=null,linkage=false){
  if(!expected||!isRecord(expected)||!Object.hasOwn(STRIPE_OBJECTS,expected.kind)||(kind&&expected.kind!==kind)||
     !safe(expected.instructionId)||!safe(expected.orderId)||!money(expected.amountMinor)||!currency(expected.currency))
    stop('INVALID_PAYMENT_INSTRUCTION');
  if(expected.providerObjectId!==undefined&&!id(expected.providerObjectId,STRIPE_OBJECTS[expected.kind].prefix))stop('INVALID_PROVIDER_OBJECT');
  if(linkage&&expected.kind==='REFUND'&&!id(expected.paymentIntentId,'pi'))stop('REFUND_SOURCE_REQUIRED');
  if(linkage&&expected.kind==='SELLER'&&(!id(expected.destinationAccount,'acct')||!id(expected.sourceChargeId,'ch')))stop('TRANSFER_SOURCE_REQUIRED');
  if(expected.paymentIntentId!==undefined&&!id(expected.paymentIntentId,'pi'))stop('REFUND_SOURCE_REQUIRED');
  if((expected.destinationAccount!==undefined&&!id(expected.destinationAccount,'acct'))||(expected.sourceChargeId!==undefined&&!id(expected.sourceChargeId,'ch')))stop('TRANSFER_SOURCE_REQUIRED');
  return expected;
}
function providerIdempotencyKey(i,mode,account){
  return 'gf_'+mode.toLowerCase()+'_'+hexHash(JSON.stringify([account,i.orderId,i.instructionId,i.kind]));
}
function metadata(params,i){
  params.set('metadata['+metadataKeys.order+']',i.orderId);
  params.set('metadata['+metadataKeys.instruction+']',i.instructionId);
  params.set('metadata['+metadataKeys.kind+']',i.kind);
}
function addAmount(params,i){params.set('amount',String(i.amountMinor));}
function reference(object,label){
  return typeof object==='string'?object:object?.object===label&&typeof object.id==='string'?object.id:null;
}
// Stripe Refund objects do not expose livemode. Their mode is scoped by the
// authenticated request credential or the verified event envelope instead.
const modeMatches=(o,live)=>isRecord(o)&&(o.livemode===live||o.object==='refund'&&!Object.hasOwn(o,'livemode'));
function isExpected(o,i,live){
  return modeMatches(o,live)&&o.object===STRIPE_OBJECTS[i.kind].name&&id(o.id,STRIPE_OBJECTS[i.kind].prefix)&&
    (!i.providerObjectId||i.providerObjectId===o.id)&&
    o.amount===i.amountMinor&&o.currency===i.currency&&
    o.metadata?.[metadataKeys.order]===i.orderId&&o.metadata?.[metadataKeys.instruction]===i.instructionId&&o.metadata?.[metadataKeys.kind]===i.kind&&
    (i.kind!=='COLLECT'||o.transfer_group===i.orderId)&&
    (i.kind!=='REFUND'||!i.paymentIntentId||reference(o.payment_intent,'payment_intent')===i.paymentIntentId)&&
    (i.kind!=='SELLER'||(!i.destinationAccount||reference(o.destination,'account')===i.destinationAccount)&&
      (!i.sourceChargeId||reference(o.source_transaction,'charge')===i.sourceChargeId)&&o.transfer_group===i.orderId);
}
function normalize(o,i,mode,providerId){
  if(!isExpected(o,i,mode==='LIVE'))stop('PROVIDER_BINDING_MISMATCH',{disposition:'RECONCILE'});
  let result='PENDING';
  if(i.kind==='COLLECT'){
    if(o.status==='succeeded'&&o.amount_received===i.amountMinor)result='SUCCEEDED';
    else if(o.status==='succeeded')result='RECONCILE';
    else if(o.status==='canceled'&&o.amount_received===0)result='FAILED';
    // Failed/declined payment attempts can still be retried on the same intent.
  }else if(i.kind==='REFUND'){
    if(o.status==='succeeded')result='SUCCEEDED';
    else if(['failed','canceled'].includes(o.status))result='FAILED';
  }else if(i.kind==='SELLER'){
    if(o.reversed===false&&o.amount_reversed===0)result='SUCCEEDED';
    else if(o.reversed===true||Number.isSafeInteger(o.amount_reversed)&&o.amount_reversed>0)result='RECONCILE';
  }
  return {providerId,providerObjectId:o.id,instructionId:i.instructionId,orderId:i.orderId,kind:i.kind,amountMinor:i.amountMinor,currency:i.currency,result,mode};
}
function rawBytes(body){
  if(typeof body==='string'){
    if(Buffer.byteLength(body)>MAX_WEBHOOK)stop('WEBHOOK_BODY_INVALID');
    return Buffer.from(body,'utf8');
  }
  if(!(body instanceof Uint8Array)||!body.byteLength||body.byteLength>MAX_WEBHOOK)stop('WEBHOOK_BODY_INVALID');
  return Buffer.from(body);
}
function validSignature(bytes,header,secret,nowMs,toleranceSeconds){
  if(typeof header!=='string'||header.length>4096||!Number.isSafeInteger(nowMs)||nowMs<0)return false;
  const pairs=header.split(',').map(part=>part.trim().split('='));
  const stamp=pairs.filter(p=>p[0]==='t'&&p.length===2).map(p=>p[1]);
  if(stamp.length!==1||!/^\d{1,12}$/.test(stamp[0]))return false;
  const present=Number(stamp[0]);
  if(Math.abs(Math.floor(nowMs/1000)-present)>toleranceSeconds)return false;
  const candidates=pairs.filter(p=>p[0]==='v1'&&p.length===2&&/^[a-f0-9]{64}$/.test(p[1]));
  if(!candidates.length||candidates.length>16)return false;
  const wanted=createHmac('sha256',secret).update(stamp[0]+'.').update(bytes).digest();
  let match=false;
  for(const [,value] of candidates)match=timingSafeEqual(wanted,Buffer.from(value,'hex'))||match;
  return match;
}
const statusFor=(status,method)=>{
  if(status===404&&method==='GET')return new PaymentProviderError('PROVIDER_LOOKUP_NOT_FOUND',{status,disposition:'RECONCILE'});
  if(status===429||status===409||status>=500||status===408)return new PaymentProviderError('PROVIDER_OUTCOME_UNKNOWN',{status,disposition:'RECONCILE'});
  // Declined at this endpoint is not authority to free the related order lock.
  return new PaymentProviderError('PROVIDER_REQUEST_REJECTED',{status,disposition:'RECONCILE'});
};

function liveFingerprint(i) {
  return JSON.stringify([i.orderId,i.instructionId,i.kind,i.amountMinor,i.currency,
    i.paymentIntentId??null,i.destinationAccount??null,i.sourceChargeId??null]);
}
export function createStripeAdapter({
  mode='TEST',providerId=mode==='LIVE'?'stripe-live':'stripe-test',
  enabled=false,secretKey,webhookSecret,transport,now=()=>Date.now(),apiVersion='2025-02-24.acacia',
  toleranceSeconds=300,expectedAccount=null,liveTransportEnabled=false,liveAuthority=null,authorizeLiveInstruction=null
}={}){
  const live=mode==='LIVE';
  const keyFormat=live?/^rk_live_[A-Za-z0-9]{8,190}$/:/^(?:sk|rk)_test_[A-Za-z0-9]{8,190}$/;
  if(!['TEST','LIVE'].includes(mode)||!safe(providerId)||enabled!==true||typeof transport!=='function'||typeof secretKey!=='string'||!keyFormat.test(secretKey)||
     typeof webhookSecret!=='string'||! /^whsec_[A-Za-z0-9]{8,190}$/.test(webhookSecret)||
     typeof now!=='function'||typeof apiVersion!=='string'||! /^\d{4}-\d{2}-\d{2}\.[a-z][a-z0-9]{0,30}$/.test(apiVersion)||
     !Number.isSafeInteger(toleranceSeconds)||toleranceSeconds<1||toleranceSeconds>300||
     (expectedAccount!==null&&!id(expectedAccount,'acct')))stop(live?'STRIPE_LIVE_CONFIGURATION_REQUIRED':'STRIPE_TEST_CONFIGURATION_REQUIRED');
  const allowlist=new Set();
  if(live){
    if(liveTransportEnabled!==true||liveAuthority?.enabled!==true||typeof authorizeLiveInstruction!=='function'||
       !safe(liveAuthority.providerContractRef,128)||!safe(liveAuthority.aggregatorAuthRef,128)||
       !Array.isArray(liveAuthority.instructions)||!liveAuthority.instructions.length||liveAuthority.instructions.length>1000)
      stop('STRIPE_LIVE_AUTHORITY_REQUIRED');
    for(const i of liveAuthority.instructions)allowlist.add(liveFingerprint(requireInstruction(i,null,true)));
  }
  const idempotency=i=>providerIdempotencyKey(i,mode,expectedAccount);
  function authorize(i,operation){
    if(!live)return;
    if(!allowlist.has(liveFingerprint(i)))stop('STRIPE_LIVE_INSTRUCTION_NOT_ALLOWLISTED');
    const checked=Object.freeze({orderId:i.orderId,instructionId:i.instructionId,kind:i.kind,amountMinor:i.amountMinor,currency:i.currency,
      paymentIntentId:i.paymentIntentId,destinationAccount:i.destinationAccount,sourceChargeId:i.sourceChargeId,providerObjectId:i.providerObjectId,operation,providerId});
    let ok=false;
    try{ok=authorizeLiveInstruction(checked)===true;}catch{}
    if(!ok)stop('STRIPE_LIVE_INDEPENDENT_AUTHORITY_REQUIRED');
  }

  async function request(method,path,{instruction=null,params=null}={}){
    const headers={Authorization:'Bearer '+secretKey,'Stripe-Version':apiVersion,Accept:'application/json'};
    if(expectedAccount)headers['Stripe-Account']=expectedAccount;
    if(method==='POST'){
      headers['Idempotency-Key']=idempotency(instruction);
      headers['Content-Type']='application/x-www-form-urlencoded';
    }
    let response;
    try{response=await transport({method,url:origin+path,headers,body:params?.toString()??undefined,redirect:'error'});}
    catch{stop('PROVIDER_OUTCOME_UNKNOWN',{disposition:'RECONCILE'});}
    if(!Number.isInteger(response?.status)||response.status<100||response.status>599)stop('PROVIDER_OUTCOME_UNKNOWN',{disposition:'RECONCILE'});
    if(response.status<200||response.status>=300)throw statusFor(response.status,method);
    let data;
    try{data=typeof response.json==='function'?await response.json():response.data;}catch{stop('PROVIDER_BODY_INVALID',{disposition:'RECONCILE'});}
    if(!modeMatches(data,live))stop('PROVIDER_MODE_MISMATCH',{disposition:'RECONCILE'});
    return data;
  }
  async function paymentIntent(i){
    requireInstruction(i,'COLLECT',true);
    authorize(i,'create_intent');
    const params=new URLSearchParams();
    addAmount(params,i);params.set('currency',i.currency);
    params.append('payment_method_types[]','card');params.set('transfer_group',i.orderId);metadata(params,i);
    const o=await request('POST','/v1/payment_intents',{instruction:i,params});
    if(!isExpected(o,i,live))stop('PROVIDER_BINDING_MISMATCH',{disposition:'RECONCILE'});
    // An intent is not a charge. No payment method or confirm request is sent.
    return {providerId,providerObjectId:o.id,idempotencyKey:idempotency(i),result:'PENDING',mode};
  }
  async function refund(i){
    requireInstruction(i,'REFUND',true);
    authorize(i,'refund');
    const params=new URLSearchParams();
    addAmount(params,i);params.set('payment_intent',i.paymentIntentId);metadata(params,i);
    const o=await request('POST','/v1/refunds',{instruction:i,params});
    if(!isExpected(o,i,live))stop('PROVIDER_BINDING_MISMATCH',{disposition:'RECONCILE'});
    // Caller sends the separate confirmation through the authoritative receipt path.
    return {providerId,providerObjectId:o.id,idempotencyKey:idempotency(i),result:'PENDING',mode};
  }
  async function transfer(i){
    requireInstruction(i,'SELLER',true);
    authorize(i,'transfer');
    const params=new URLSearchParams();
    addAmount(params,i);params.set('currency',i.currency);params.set('transfer_group',i.orderId);
    params.set('destination',i.destinationAccount);params.set('source_transaction',i.sourceChargeId);metadata(params,i);
    const o=await request('POST','/v1/transfers',{instruction:i,params});
    if(!isExpected(o,i,live))stop('PROVIDER_BINDING_MISMATCH',{disposition:'RECONCILE'});
    return {providerId,providerObjectId:o.id,idempotencyKey:idempotency(i),result:'PENDING',mode};
  }
  async function retrieve({providerObjectId,expected}={}){
    const i=requireInstruction(expected,null,true);
    const {prefix,collection}=STRIPE_OBJECTS[i.kind];
    if(!id(providerObjectId,prefix)||i.providerObjectId&&i.providerObjectId!==providerObjectId)stop('INVALID_PROVIDER_OBJECT');
    authorize({...i,providerObjectId},'retrieve');
    const o=await request('GET','/v1/'+collection+'/'+providerObjectId);
    return {...normalize(o,{...i,providerObjectId},mode,providerId),source:'AUTHENTICATED_RETRIEVAL'};
  }
  function verifyWebhook({rawBody,signature,expected}={}){
    const i=requireInstruction(expected,null,true);
    const bytes=rawBytes(rawBody);
    if(!bytes.length||!validSignature(bytes,signature,webhookSecret,now(),toleranceSeconds))stop('WEBHOOK_SIGNATURE_INVALID');
    let event;
    try{event=JSON.parse(bytes.toString('utf8'));}catch{stop('WEBHOOK_BODY_INVALID');}
    if(!isRecord(event)||event.livemode!==live||event.object!=='event'||!id(event.id,'evt')||
      !Number.isSafeInteger(event.created)||event.created<0||
      (expectedAccount?event.account!==expectedAccount:event.account!=null))stop('WEBHOOK_NOT_AUTHORIZED');
    if(!relevantType.has(event.type))return {mode,source:'SIGNED_WEBHOOK',receiptId:event.id,result:'IGNORED'};
    const obj=event.data?.object;
    if(mappedKind[obj?.object]!==i.kind||!event.type.startsWith(obj.object+'.'))stop('PROVIDER_BINDING_MISMATCH',{disposition:'RECONCILE'});
    authorize({...i,providerObjectId:obj.id},'webhook_receipt');
    const result=normalize(obj,i,mode,providerId);
    if(event.type==='transfer.reversed')result.result='RECONCILE';
    if(event.type==='payment_intent.processing'||event.type==='payment_intent.payment_failed')result.result='PENDING';
    if(event.type==='payment_intent.succeeded'&&result.result!=='SUCCEEDED')result.result='RECONCILE';
    if(event.type==='payment_intent.canceled'&&result.result!=='FAILED')result.result='RECONCILE';
    // Event ordering is caller-owned. Do not regress an already verified state
    // on a delayed nonterminal event; compare immutable operation and receipt IDs.
    return {...result,source:'SIGNED_WEBHOOK',receiptId:event.id,observedAt:event.created};
  }
  function verifyMarketWebhook(input){
    const result=verifyWebhook(input);
    if(!['SUCCEEDED','FAILED'].includes(result.result))return null;
    const {providerId,receiptId,instructionId,orderId,kind,amountMinor}=result;
    return {providerId,receiptId,instructionId,orderId,kind,result:result.result,amountMinor,currency:result.currency.toUpperCase()};
  }
  return Object.freeze({mode,providerId,paymentIntent,refund,transfer,retrieve,verifyWebhook,verifyMarketWebhook});
}

export function createStripeTestAdapter(options={}){
  if(options.mode&&options.mode!=='TEST')stop('STRIPE_TEST_CONFIGURATION_REQUIRED');
  return createStripeAdapter({...options,mode:'TEST'});
}
