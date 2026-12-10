import assert from 'node:assert/strict';
import test from 'node:test';
import {createHmac} from 'node:crypto';
import {createStripeAdapter,createStripeTestAdapter} from './index.mjs';

const webhookSecret=['whsec','FixtureNeverReal'].join('_');
const testKey=['sk','test','FixtureNeverReal'].join('_');
const liveKey=['rk','live','FixtureNeverReal'].join('_');
const now=1722600000000;
const collect={instructionId:'collect-1',orderId:'order-1',kind:'COLLECT',amountMinor:2000,currency:'cny'};
const refund={...collect,instructionId:'refund-1',kind:'REFUND',amountMinor:500,paymentIntentId:'pi_fixture'};
const transfer={...collect,instructionId:'seller-1',kind:'SELLER',amountMinor:1400,destinationAccount:'acct_fixture',sourceChargeId:'ch_fixture'};
const metadata=i=>({gf_order_id:i.orderId,gf_instruction_id:i.instructionId,gf_instruction_kind:i.kind});
const object=(i,{live=false,status='succeeded',...changes}={})=>{
  const base={amount:i.amountMinor,currency:i.currency,metadata:metadata(i)};
  if(i.kind==='COLLECT')return {...base,id:'pi_fixture',object:'payment_intent',status,transfer_group:i.orderId,amount_received:status==='succeeded'?i.amountMinor:0,livemode:live,...changes};
  if(i.kind==='REFUND')return {...base,id:'re_fixture',object:'refund',status,payment_intent:i.paymentIntentId,...changes};
  return {...base,id:'tr_fixture',object:'transfer',transfer_group:i.orderId,destination:i.destinationAccount,source_transaction:i.sourceChargeId,livemode:live,reversed:false,amount_reversed:0,...changes};
};
const stage=(opts={})=>createStripeTestAdapter({enabled:true,secretKey:testKey,webhookSecret,transport:async()=>assert.fail('network must not be called'),now:()=>now,...opts});
function signed(i,{type,live=false,stamp=Math.floor(now/1000),changes={},eventDetails={},bodySecret=webhookSecret}={}){
  const o=object(i,{live,...changes});
  const rawBody=Buffer.from(JSON.stringify({object:'event',id:'evt_fixture',livemode:live,created:stamp,type:type??(i.kind==='COLLECT'?'payment_intent.succeeded':i.kind==='REFUND'?'refund.updated':'transfer.created'),data:{object:o},...eventDetails}));
  const digest=createHmac('sha256',bodySecret).update(stamp+'.').update(rawBody).digest('hex');
  return {rawBody,signature:'t='+stamp+',v1='+digest,expected:i};
}
test('explicit config uses only an injected transport and no live credentials by default',()=>{
  assert.throws(()=>createStripeTestAdapter({secretKey:testKey,webhookSecret}),{code:'STRIPE_TEST_CONFIGURATION_REQUIRED'});
  assert.throws(()=>stage({secretKey:liveKey}),{code:'STRIPE_TEST_CONFIGURATION_REQUIRED'});
  assert.throws(()=>stage({mode:'LIVE'}),{code:'STRIPE_TEST_CONFIGURATION_REQUIRED'});
});
test('test calls create an unconfirmed intent or pending accounting references',async()=>{
  const seen=[];
  const adapter=stage({transport:async req=>{
    seen.push(req);
    const p=new URLSearchParams(req.body);
    const input=[collect,refund,transfer].find(i=>i.instructionId===p.get('metadata[gf_instruction_id]'));
    return {status:200,data:object(input,{status:input.kind==='COLLECT'?'requires_payment_method':'succeeded'})};
  }});
  const a=await adapter.paymentIntent(collect);
  const b=await adapter.paymentIntent(collect);
  const c=await adapter.refund(refund),d=await adapter.transfer(transfer);
  assert.deepEqual([a.result,c.result,d.result],['PENDING','PENDING','PENDING']);
  assert.equal(a.idempotencyKey,b.idempotencyKey);
  assert.notEqual(a.idempotencyKey,c.idempotencyKey);
  const paths=seen.map(x=>new URL(x.url).pathname);
  assert.deepEqual(paths,['/v1/payment_intents','/v1/payment_intents','/v1/refunds','/v1/transfers']);
  assert.equal(new URLSearchParams(seen[0].body).get('confirm'),null);
  assert.equal(new URLSearchParams(seen[0].body).get('payment_method'),null);
  assert.equal(new URLSearchParams(seen[2].body).get('payment_intent'),'pi_fixture');
  assert.equal(new URLSearchParams(seen[3].body).get('source_transaction'),'ch_fixture');
  assert.ok(!JSON.stringify(a).includes(testKey));
  await assert.rejects(()=>adapter.transfer({...transfer,sourceChargeId:undefined}),{code:'TRANSFER_SOURCE_REQUIRED'});
  assert.equal(seen.length,4);
});
test('ambiguous network outcomes are never classed paid, preserve stable key on retry',async()=>{
  const seen=[];
  const adapter=stage({transport:async ({headers})=>{
    seen.push(headers['Idempotency-Key']);
    if(seen.length===1)throw Error('fixture lost connection after send');
    return {status:503,data:{error:{message:'do not expose metadata'}}};
  }});
  for(let i=0;i<2;i++)await assert.rejects(()=>adapter.paymentIntent(collect),{code:'PROVIDER_OUTCOME_UNKNOWN',disposition:'RECONCILE'});
  assert.equal(seen[0],seen[1]);
});
test('authentic terminal receipts require raw signed bytes plus exact local instruction',()=>{
  const adapter=stage(),packet=signed(collect);
  assert.deepEqual(adapter.verifyMarketWebhook(packet),{
    providerId:'stripe-test',receiptId:'evt_fixture',orderId:'order-1',instructionId:'collect-1',
    kind:'COLLECT',result:'SUCCEEDED',amountMinor:2000,currency:'CNY'
  });
  assert.equal(adapter.verifyMarketWebhook(signed(refund)).kind,'REFUND');
  assert.equal(adapter.verifyMarketWebhook(signed(transfer)).kind,'SELLER');
  assert.equal(adapter.verifyMarketWebhook(signed(collect,{type:'payment_intent.payment_failed',changes:{status:'requires_payment_method'}})),null);
  assert.equal(adapter.verifyMarketWebhook(signed(collect,{type:'payment_intent.canceled',changes:{status:'canceled'}})).result,'FAILED');
  assert.equal(adapter.verifyMarketWebhook(signed(transfer,{type:'transfer.reversed',changes:{amount_reversed:100,reversed:false}})),null);
  assert.throws(()=>adapter.verifyMarketWebhook({...packet,rawBody:Buffer.concat([packet.rawBody,Buffer.from(' ')])}),{code:'WEBHOOK_SIGNATURE_INVALID'});
  assert.throws(()=>adapter.verifyMarketWebhook(signed(collect,{stamp:Math.floor(now/1000)-301})),{code:'WEBHOOK_SIGNATURE_INVALID'});
  assert.throws(()=>adapter.verifyMarketWebhook({...packet,expected:{...collect,amountMinor:2001}}),{code:'PROVIDER_BINDING_MISMATCH'});
  assert.throws(()=>adapter.verifyMarketWebhook(signed(collect,{live:true})),{code:'WEBHOOK_NOT_AUTHORIZED'});
  assert.throws(()=>adapter.verifyMarketWebhook(signed(collect,{eventDetails:{account:'acct_wrong'}})),{code:'WEBHOOK_NOT_AUTHORIZED'});
});
test('authenticated reconciliation binds exact object, source, destination and amounts',async()=>{
  const adapter=stage({transport:async req=>{
    assert.equal(req.method,'GET');assert.equal(req.body,undefined);assert.equal(req.headers['Idempotency-Key'],undefined);
    assert.equal(req.url,'https://api.stripe.com/v1/transfers/tr_fixture');
    return {status:200,data:object(transfer)};
  }});
  const value=await adapter.retrieve({providerObjectId:'tr_fixture',expected:transfer});
  assert.equal(value.result,'SUCCEEDED');assert.equal(value.source,'AUTHENTICATED_RETRIEVAL');
  await assert.rejects(()=>adapter.retrieve({providerObjectId:'tr_fixture',expected:{...transfer,sourceChargeId:'ch_other'}}),{code:'PROVIDER_BINDING_MISMATCH'});
  await assert.rejects(()=>adapter.retrieve({providerObjectId:'../irrelevant',expected:transfer}),{code:'INVALID_PROVIDER_OBJECT'});
});
test('optional live path is disabled unless restricted credentials, separate authority and exact allowlist agree',async()=>{
  const config={mode:'LIVE',enabled:true,secretKey:liveKey,webhookSecret,now:()=>now};
  let calls=0;
  let authorized=true;
  const liveAuthority={enabled:true,providerContractRef:'contract-fixture',aggregatorAuthRef:'approved-fixture',instructions:[collect]};
  const transport=async()=>{calls++;return {status:200,data:object(collect,{live:true,status:'requires_payment_method'})};};
  assert.throws(()=>createStripeAdapter({...config,transport}),{code:'STRIPE_LIVE_AUTHORITY_REQUIRED'});
  assert.throws(()=>createStripeAdapter({...config,secretKey:liveKey.replace('rk','sk'),transport}),{code:'STRIPE_LIVE_CONFIGURATION_REQUIRED'});
  const adapter=createStripeAdapter({...config,transport,liveTransportEnabled:true,liveAuthority,authorizeLiveInstruction:()=>authorized});
  await assert.rejects(()=>adapter.paymentIntent({...collect,amountMinor:2001}),{code:'STRIPE_LIVE_INSTRUCTION_NOT_ALLOWLISTED'});
  authorized=false;await assert.rejects(()=>adapter.paymentIntent(collect),{code:'STRIPE_LIVE_INDEPENDENT_AUTHORITY_REQUIRED'});
  assert.equal(calls,0);
  authorized=true;assert.equal((await adapter.paymentIntent(collect)).result,'PENDING');
  assert.equal(calls,1); // This was an in-memory mock, not a live call.
  assert.equal(adapter.verifyMarketWebhook(signed(collect,{live:true})).providerId,'stripe-live');
  assert.throws(()=>adapter.verifyWebhook(signed(collect)),{code:'WEBHOOK_NOT_AUTHORIZED'});
});
