import assert from 'node:assert/strict';
import test from 'node:test';
import {createHmac} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {configuredStripe,frozenStripeInstruction,installStripeBindings,readStripeEvent} from './stripe.mjs';

test('Stripe bridge checks original DB instruction, pinned object and mode before producing a receipt',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE market_instructions(id TEXT PRIMARY KEY,body TEXT)');
    installStripeBindings(db);
    const providerId='stripe-fixture',secret=['whsec','BridgeFixture'].join('_');
    const authority={provider:{id:providerId},stripe:{enabled:true,mode:'TEST',providerId}};
    const env={FACTORY_STRIPE_RESTRICTED_KEY:['sk','test','BridgeFixture'].join('_'),FACTORY_STRIPE_WEBHOOK_SECRET:secret};
    const stripe=configuredStripe(authority,{env});
    assert.equal(configuredStripe({...authority,stripe:{...authority.stripe,enabled:false}},{env}),null);
    const i={id:'deposit-test',orderId:'order-test',kind:'COLLECT',currency:'CNY',amountMinor:123,providerId,state:'PENDING'};
    db.prepare('INSERT INTO market_instructions VALUES(?,?)').run(i.id,JSON.stringify(i));
    const t=Math.floor(Date.now()/1000),id='pi_neverreal';
    db.prepare('INSERT INTO stripe_bindings VALUES(?,?,?,?)').run(i.id,id,'TEST',t);
    const obj={object:'payment_intent',id,currency:'cny',amount:i.amountMinor,amount_received:i.amountMinor,status:'succeeded',
      transfer_group:i.orderId,livemode:false,metadata:{gf_order_id:i.orderId,gf_instruction_id:i.id,gf_instruction_kind:i.kind}};
    const toArgs=(over={})=>{
      const body=Buffer.from(JSON.stringify({object:'event',id:'evt_fixture',type:'payment_intent.succeeded',created:t,livemode:false,data:{object:{...obj,...over}}}));
      return {db,authority,stripe,body,signature:'t='+t+',v1='+createHmac('sha256',secret).update(t+'.').update(body).digest('hex')};
    };
    assert.equal(frozenStripeInstruction(db,authority,i.id,providerId).expected.providerObjectId,id);
    assert.equal(readStripeEvent(toArgs())?.instructionId,i.id);
    assert.equal(readStripeEvent(toArgs({id:'pi_wrong'})),null);
    assert.equal(readStripeEvent(toArgs({amount_received:124})),null);
    assert.equal(readStripeEvent({...toArgs(),signature:'unverified'}),null);
    db.prepare("UPDATE stripe_bindings SET mode='LIVE'").run();
    assert.equal(readStripeEvent(toArgs()),null);
  }finally{db.close();}
});
