import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {install,handle,marketLineageLock,assertDeliveryAllowed} from './index.mjs';

const actor=(role,tenantId)=>({role,tenantId,userId:tenantId+'-user'});
const seller=actor('owner','studio-seller');
const buyer=actor('buyer','studio-buyer');
const stranger=actor('owner','studio-other');
const processor=actor('provider','fixture-provider');
const auditor=actor('auditor','compliance-review');
const projectId='demo-project';
const buildSha256='a'.repeat(64);
const publishBody={projectId,buildSha256,evidenceRef:'operator-listing-approval'};

function scenario(t,overrides={}){
  const db=new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE ownership (id TEXT PRIMARY KEY, tenant TEXT, epoch INTEGER) STRICT; INSERT INTO ownership VALUES('demo-project','studio-seller',4);");
  install(db);
  t.after(()=>db.close());
  let now=1_700_000_000_000;
  const facts={
    projectId,buildSha256,rootId:'demo-lineage',sellerTenantId:seller.tenantId,
    versionId:'v1',rulesetId:'test-rule',verdictId:'signed-verdict',approvalId:'signed-listing-approval',ownerEpoch:4,projectRevision:9,
    verdict:'PASS',approved:true,platformNative:true,rightsVerified:true,historyComplete:true,
    lineageCount:1,fullProjectGrants:1,grantSequence:7,score:85,sku:'B',scope:'授权的小游戏工程',
    certificateRef:'certificate-private-ref',codename:'省灯试件',currency:'CNY',priceMinor:10_000,commissionMinor:1_000,warrantyMinor:3_000,warrantyDays:60,
    ...overrides,
  };
  const market={
    enabled:true,providerId:'test-only-provider',
    listingEvidence(body){
      return body.evidenceRef==='operator-listing-approval'?{...facts}:null;
    },
    buyerEvidence(body, listing, who){
      return ['verified-buy','reject-disclosure'].includes(body.evidenceRef)?{approved:true,listingId:listing.id,buyerTenantId:who.tenantId,buildSha256,
        acceptsPriorFullProjectGrant:body.evidenceRef==='verified-buy'}:null;
    },
    contractEvidence(body,o){
      if(!['signed','wrong-version'].includes(body.evidenceRef))return null;
      return {orderId:o.id,manifestSha256:o.manifestSha256,contractId:'fixture-signed-docket',effective:true,permitsTransfer:true,
        sellerTenantId:o.sellerTenantId,buyerTenantId:o.buyerTenantId,buildSha256:body.evidenceRef==='signed'?buildSha256:'b'.repeat(64)};
    },
    cancellationEvidence(body,o){
      return body.evidenceRef==='refund-reviewed'?{approved:true,orderId:o.id,manifestSha256:o.manifestSha256,permitsRefund:true}:null;
    },
    disputeEvidence(body,o){
      return body.evidenceRef==='reviewed-dispute'?{approved:true,orderId:o.id,manifestSha256:o.manifestSha256,disputeAt:o.dispute.at}:null;
    },
    canAudit(who){return who.tenantId===auditor.tenantId;},
    verifyReceipt(body){
      // This callback is available only on this isolated test store.
      return body.signature==='fixture-synthetic-signature'?body.payload:null;
    },
    moveProject(order,_actor,store){
      return store.prepare('UPDATE ownership SET tenant=?,epoch=epoch+1 WHERE id=? AND tenant=? AND epoch=?')
        .run(order.buyerTenantId,order.manifest.terms.projectId,order.sellerTenantId,order.manifest.terms.ownerEpoch).changes===1;
    },
  };
  const fail=(code,message,status)=>{throw Object.assign(new Error(message),{code,status});};
  function run(who,name,body={}){
    db.exec('BEGIN IMMEDIATE');
    try{
      const v=handle({db,actor:who,now,fail,market},'market.'+name,body);
      db.exec('COMMIT');return v;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  function lock(){
    const listing=run(seller,'publish',publishBody).listing;
    return run(buyer,'lock',{listingId:listing.id,revision:1,evidenceRef:'verified-buy'}).order;
  }
  function status(order){return run(buyer,'status',{orderId:order.id}).order;}
  function change(who,name,order,body={}){
    return run(who,name,{orderId:order.id,revision:status(order).revision,...body});
  }
  function pay(who,order,kind){
    return change(who,'payment',order,{kind}).instruction;
  }
  function notice(instruction,receiptId,result='SUCCEEDED',changes={},signature='fixture-synthetic-signature',who=processor){
    const {providerId,id:instructionId,orderId,kind,amountMinor,currency}=instruction;
    return run(who,'receipt',{payload:{providerId,receiptId,instructionId,orderId,kind,result,amountMinor,currency,...changes},signature});
  }
  return {run,market,facts,db,lock,status,change,pay,notice,after(days){now+=days*86_400_000;}};
}

const has=(code)=>(e)=>e.code===code;

test('off by default; only an authoritative exact listing can publish; disclosure projection is limited',t=>{
  const a=scenario(t);
  a.market.enabled=false;
  assert.throws(()=>a.run(seller,'publish',publishBody),has('MARKET_DISABLED'));
  a.market.enabled=true;
  assert.throws(()=>a.run(buyer,'publish',publishBody),has('FORBIDDEN'));
  assert.throws(()=>a.run(stranger,'publish',publishBody),has('FORBIDDEN'));
  assert.throws(()=>a.run(seller,'publish',{...publishBody,buildSha256:'c'.repeat(64)}),has('LISTING_INELIGIBLE'));
  const initial=a.facts.historyComplete;
  a.facts.historyComplete=false;
  assert.throws(()=>a.run(seller,'publish',publishBody),has('LISTING_INELIGIBLE'));
  a.facts.historyComplete=initial;
  a.facts.score=84;
  assert.throws(()=>a.run(seller,'publish',publishBody),has('LISTING_INELIGIBLE'));
  a.facts.score=85;
  const listing=a.run(seller,'publish',publishBody).listing;
  const [publicItem]=a.run(stranger,'list').listings;
  assert.equal(publicItem.id,listing.id);
  assert.match(publicItem.disclosure,/完整工程授权/u);
  for(const key of ['terms','sellerTenantId','buildSha256','verdictId','evidenceRef','rootId'])
    assert.ok(!Object.hasOwn(publicItem,key));
  assert.throws(()=>a.run(seller,'publish',publishBody),has('LINEAGE_ALREADY_LISTED'));
  assert.throws(()=>assertDeliveryAllowed(a.db,{id:projectId},{stage:'grant',kind:'FULL_PROJECT'}),has('MARKET_DELIVERY_FROZEN'));
  assert.equal(marketLineageLock(a.db,{projectId}).state,'ACTIVE');
});
test('lock is unique, buyer-scoped, requires prior-grant disclosure, and pins authority revisions',t=>{
  const a=scenario(t);
  const listing=a.run(seller,'publish',publishBody).listing;
  const lockBody={listingId:listing.id,revision:listing.revision,evidenceRef:'verified-buy'};
  assert.throws(()=>a.run(seller,'lock',lockBody),has('FORBIDDEN'));
  assert.throws(()=>a.run(buyer,'lock',{...lockBody,evidenceRef:'reject-disclosure'}),has('BUYER_INELIGIBLE'));
  a.facts.grantSequence++;
  assert.throws(()=>a.run(buyer,'lock',lockBody),has('LISTING_EVIDENCE_CHANGED'));
  a.facts.grantSequence--;
  const {listing:next,order}=a.run(buyer,'lock',lockBody);
  assert.equal(order.manifest.terms.ownerEpoch,4);
  assert.equal(order.manifest.terms.grantSequence,7);
  assert.equal(next.state,'LOCKED');
  assert.equal(a.run(buyer,'list').listings.length,0);
  assert.throws(()=>a.run(seller,'delist',{listingId:listing.id,revision:next.revision}),has('INVALID_STATE'));
  assert.throws(()=>a.run(stranger,'lock',{...lockBody,revision:next.revision}),has('INVALID_STATE'));
  assert.throws(()=>a.run(stranger,'status',{orderId:order.id}),has('NOT_FOUND'));
  assert.equal(a.run(auditor,'status',{orderId:order.id}).order.id,order.id);
  assert.throws(()=>assertDeliveryAllowed(a.db,{id:projectId},{stage:'redeem',kind:'PLAYABLE_PACKAGE'}),has('MARKET_DELIVERY_FROZEN'));
  assert.equal(a.db.prepare('SELECT count(*) AS n FROM market_orders').get().n,1);
});
test('separates contract, verified payment, ownership and fund legs; duplicate notices never credit twice',t=>{
  const a=scenario(t),o=a.lock(),i=a.pay(buyer,o,'COLLECT');
  assert.equal(a.status(o).balance.received,0);
  assert.throws(()=>a.notice(i,'wrong-money','SUCCEEDED',{amountMinor:1}),has('PAYMENT_RECEIPT_MISMATCH'));
  assert.throws(()=>a.notice(i,'unverified','SUCCEEDED',{},'invalid-signature'),has('MARKET_EVIDENCE_REQUIRED'));
  assert.throws(()=>a.notice(i,'role-mismatch','SUCCEEDED',{},'fixture-synthetic-signature',buyer),has('FORBIDDEN'));
  assert.throws(()=>a.change(seller,'contract',o,{evidenceRef:'wrong-version'}),has('CONTRACT_MISMATCH'));
  a.change(seller,'contract',o,{evidenceRef:'signed'});
  a.notice(i,'waiting','UNKNOWN');
  assert.throws(()=>a.change(seller,'confirm',o),has('INVALID_STATE'));
  assert.equal(a.pay(buyer,o,'COLLECT').id,i.id);
  a.notice(i,'settled');
  assert.equal(a.notice(i,'settled').replayed,true);
  a.notice(i,'settled-another-delivery-id');
  assert.equal(a.status(o).balance.received,10_000);
  assert.throws(()=>a.notice(i,'settled','UNKNOWN'),has('PAYMENT_RECEIPT_CONFLICT'));
  a.change(seller,'confirm',o);
  assert.throws(()=>a.change(seller,'transfer',o),has('TRANSFER_NOT_APPROVED'));
  a.change(buyer,'confirm',o);
  assert.throws(()=>a.change(buyer,'transfer',o),has('TRANSFER_NOT_APPROVED'));
  a.change(seller,'transfer',o);
  assert.equal(a.status(o).state,'MOVED');
  assert.deepEqual({...a.db.prepare('SELECT tenant,epoch FROM ownership WHERE id=?').get(projectId)},{tenant:buyer.tenantId,epoch:5});
  assert.equal(assertDeliveryAllowed(a.db,{id:projectId},{stage:'grant',kind:'FULL_PROJECT'}),true);
  const sc=a.pay(seller,o,'SELLER'),pc=a.pay(seller,o,'PLATFORM'),wc=a.pay(seller,o,'WARRANTY_HOLD');
  assert.equal(sc.amountMinor,6_000);
  assert.equal(a.status(o).balance.seller,0);
  a.notice(sc,'seller-leg');a.notice(pc,'platform-leg');a.notice(wc,'hold-leg');
  assert.deepEqual(a.status(o).balance,{received:10_000,escrow:0,warranty:3_000,seller:6_000,platform:1_000,refunded:0});
  assert.throws(()=>a.pay(seller,o,'WARRANTY_RELEASE'),has('INVALID_PAYMENT_STATE'));
  a.after(60);
  const final=a.pay(seller,o,'WARRANTY_RELEASE');
  a.notice(final,'warranty-release');
  assert.deepEqual(a.status(o).balance,{received:10_000,escrow:0,warranty:0,seller:9_000,platform:1_000,refunded:0});
});
test('approved cancellation does not unlock an uncertain or late payment; refund closes only with actual receipt',t=>{
  const a=scenario(t),o=a.lock(),i=a.pay(buyer,o,'COLLECT');
  a.notice(i,'collection-unknown','UNKNOWN');
  assert.throws(()=>a.change(buyer,'cancel',o,{evidenceRef:'not-approved'}),has('MARKET_EVIDENCE_REQUIRED'));
  a.change(buyer,'cancel',o,{evidenceRef:'refund-reviewed'});
  assert.throws(()=>a.change(buyer,'close',o),has('ORDER_STILL_OPEN'));
  a.notice(i,'collection-late-success');
  assert.equal(a.status(o).balance.escrow,10_000);
  assert.throws(()=>a.change(buyer,'close',o),has('ORDER_STILL_OPEN'));
  const refund=a.pay(buyer,o,'REFUND');
  assert.throws(()=>a.change(buyer,'close',o),has('ORDER_STILL_OPEN'));
  a.notice(refund,'refund-success');
  assert.equal(a.change(buyer,'close',o).order.state,'CLOSED_UNSOLD');
  assert.equal(a.status(o).balance.refunded,10_000);
  assert.equal(marketLineageLock(a.db,{projectId}),null);
  assert.notEqual(a.run(seller,'publish',publishBody).listing.id,o.listingId);
});
test('disputes stop new instructions but do not erase verified events that already happened',t=>{
  const a=scenario(t),o=a.lock(),i=a.pay(buyer,o,'COLLECT');
  a.change(buyer,'dispute',o,{reason:'争议中'});
  assert.throws(()=>a.pay(buyer,o,'COLLECT'),has('MARKET_IN_DISPUTE'));
  a.notice(i,'arrived-after-dispute');
  assert.equal(a.status(o).balance.received,10_000);
  assert.throws(()=>a.change(stranger,'resolveDispute',o,{evidenceRef:'reviewed-dispute'}),has('FORBIDDEN'));
  a.change(auditor,'resolveDispute',o,{evidenceRef:'reviewed-dispute'});
  assert.equal(a.status(o).dispute,null);
});
