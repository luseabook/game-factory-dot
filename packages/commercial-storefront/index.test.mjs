import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import * as market from '../commercial-market/index.mjs';
import * as storefront from './index.mjs';

const seller={role:'owner',tenantId:'private-seller',userId:'private-seller-owner'};
const buyer={role:'buyer',tenantId:'private-buyer',userId:'private-buyer-user'};
const otherBuyer={role:'buyer',tenantId:'other-company',userId:'other-company-user'};
const fakeProvider={role:'provider',tenantId:'provider-hidden',userId:'provider-user-hidden'};
const sha='d'.repeat(64);
const at=1_700_000_000_000;
const fail=(code,message,status)=>{throw Object.assign(new Error(message),{code,status});};
const err=(status,code)=>e=>e.status===status&&e.code===code;
const {listPublicListings,getPublicListing}=storefront;

function scenario(t){
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON;');market.install(db);storefront.install(db);
  t.after(()=>db.close());
  const facts=new Map(),approved=new Map();
  const marketConfig={
    enabled:true,providerId:'private-synthetic-provider',
    listingEvidence({projectId,buildSha256,evidenceRef}){
      const fact=facts.get(projectId);
      return fact?.buildSha256===buildSha256&&evidenceRef==='evidence-private-'+projectId?{...fact}:null;
    },
    buyerEvidence({listingId,evidenceRef},listing,actor){
      return evidenceRef==='buyer-private-proof'?{approved:true,listingId,buyerTenantId:actor.tenantId,
        buildSha256:listing.terms.buildSha256,acceptsPriorFullProjectGrant:true}:null;
    },
    contractEvidence({_proof,evidenceRef},order){
      return evidenceRef==='private-contract-proof'?{effective:true,permitsTransfer:true,orderId:order.id,
        manifestSha256:order.manifestSha256,buyerTenantId:order.buyerTenantId,sellerTenantId:order.sellerTenantId,
        buildSha256:order.manifest.terms.buildSha256,contractId:'private-contract-id'}:null;
    },
    cancellationEvidence({evidenceRef},order){
      return evidenceRef==='private-cancel-proof'?{approved:true,permitsRefund:true,orderId:order.id,manifestSha256:order.manifestSha256}:null;
    },
    moveProject(){return true;}, // This intentionally tests ledger projection, not an actual ownership transfer.
    verifyReceipt({payload,signature},actor){
      return signature==='isolated-test-receipt'&&actor.userId===fakeProvider.userId?payload:null;
    },
  };
  let publicCalls=0;
  const ctx={db,fail,now:at,market:marketConfig,storefrontEnabled:true,
    verifyStorefrontListing({listing,terms}){
      publicCalls++;return approved.get(listing.id)===`${terms.projectId}:${terms.versionId}:${terms.ownerEpoch}:${terms.buildSha256}`;
    }};
  const run=(actor,action,body)=>actor===null?storefront.handle(ctx,action,body):market.handle({...ctx,actor},'market.'+action,body);
  const project=(id,codename,sku='A')=>({
    rootId:'root-private-'+id,projectId:id,sellerTenantId:seller.tenantId,versionId:'version-hidden-v1',buildSha256:sha,
    verdictId:'verdict-hidden',approvalId:'approval-hidden',rulesetId:'rules-hidden',
    ownerEpoch:4,projectRevision:5,score:88,verdict:'PASS',approved:true,platformNative:true,rightsVerified:true,
    historyComplete:true,lineageCount:1,fullProjectGrants:sku==='B'?1:0,grantSequence:9,
    codename,currency:'CNY',priceMinor:2300,warrantyDays:30,warrantyMinor:700,commissionMinor:100,
    certificateRef:sku==='B'?'private-certificate-ref':null,sku,scope:'内部不可公开材料',
  });
  const approve=({id,terms})=>approved.set(id,`${terms.projectId}:${terms.versionId}:${terms.ownerEpoch}:${terms.buildSha256}`);
  function create(id,codename,sku='A',show=true){
    facts.set(id,project(id,codename,sku));
    const listing=run(seller,'publish',{projectId:id,buildSha256:sha,evidenceRef:'evidence-private-'+id}).listing;
    if(show)approve(listing);
    return listing;
  }
  function seedRecord(id,codename,show=false){
    const terms=project(id,codename);
    facts.set(id,terms);
    const params={...terms};
    for(const key of ['verdict','approved','platformNative','rightsVerified','historyComplete','lineageCount'])delete params[key];
    const listing={id,state:'ACTIVE',revision:1,terms:params,evidenceRef:'evidence-private-'+id,createdAt:at,orderId:null};
    db.prepare('INSERT INTO market_listings VALUES(?,?,?,?,?,?)').run(id,terms.rootId,seller.tenantId,'ACTIVE',1,JSON.stringify(listing));
    if(show)approve(listing);
  }
  const lock=(listing,by=buyer)=>run(by,'lock',{listingId:listing.id,revision:listing.revision,evidenceRef:'buyer-private-proof'}).order;
  const detail=(orderId,by=buyer)=>storefront.handle({...ctx,actor:by},'storefront.purchase',{orderId}).purchase;
  const mine=(filter={},by=buyer)=>storefront.handle({...ctx,actor:by},'storefront.purchases',filter);
  const command=(who,action,order,other={})=>{
    const latest=run(buyer,'status',{orderId:order.id}).order;
    return run(who,action,{orderId:latest.id,revision:latest.revision,...other});
  };
  const notify=(instruction,result,seq)=>run(fakeProvider,'receipt',{
    signature:'isolated-test-receipt',
    payload:{instructionId:instruction.id,orderId:instruction.orderId,providerId:instruction.providerId,kind:instruction.kind,
      amountMinor:instruction.amountMinor,currency:instruction.currency,receiptId:'private-receipt-'+seq,result},
  });
  return {ctx,create,lock,approve,facts,approved,detail,mine,command,notify,seedRecord,run,get publicCalls(){return publicCalls;}};
}

test('anonymous listing read requires global opt-in, exact publication and fresh frozen market approval',t=>{
  const s=scenario(t),listed=s.create('project-approved','晶灯样机','B'),privateListing=s.create('private-project','不应公开','A',false);
  assert.throws(()=>listPublicListings({...s.ctx,storefrontEnabled:false}),err(404,'NOT_FOUND'));
  assert.throws(()=>listPublicListings({...s.ctx,verifyStorefrontListing:undefined}),err(404,'NOT_FOUND'));
  assert.throws(()=>getPublicListing(s.ctx,privateListing.id),err(404,'NOT_FOUND'));
  const result=getPublicListing(s.ctx,listed.id).listing;
  assert.deepEqual(result,{id:listed.id,revision:1,codename:'晶灯样机',sku:'B',currency:'CNY',priceMinor:2300,state:'ACTIVE',disclosure:'存在过完整工程授权'});
  const strict=JSON.stringify(listPublicListings(s.ctx));
  for(const value of ['private-seller','project-approved','buildSha256','rules-hidden','evidence-private','approval-hidden','certificate','内部不可公开材料','grantSequence','commission','warranty','不应公开']){
    assert.ok(!strict.includes(value),value);
  }
  s.facts.get(listed.terms.projectId).grantSequence++;
  assert.deepEqual(listPublicListings(s.ctx),{listings:[],nextCursor:null});
  assert.throws(()=>getPublicListing(s.ctx,listed.id),err(404,'NOT_FOUND'));
  s.facts.get(listed.terms.projectId).grantSequence--;
  s.facts.get(listed.terms.projectId).rightsVerified=false;
  assert.throws(()=>getPublicListing(s.ctx,listed.id),err(404,'NOT_FOUND'));
  s.facts.get(listed.terms.projectId).rightsVerified=true;
  s.approved.delete(listed.id);
  assert.throws(()=>getPublicListing(s.ctx,listed.id),err(404,'NOT_FOUND'));
  s.approve(listed);
  s.lock(listed);
  assert.throws(()=>getPublicListing(s.ctx,listed.id),err(404,'NOT_FOUND'));
  const delisted=s.create('project-delisted','已撤样机');
  s.run(seller,'delist',{listingId:delisted.id,revision:1});
  assert.throws(()=>getPublicListing(s.ctx,delisted.id),err(404,'NOT_FOUND'));
});

test('type-safe text search, filters, UUID detail, and non-leaking continuations',t=>{
  const s=scenario(t),a=s.create('alpha-v1','ＡLpha 样机'),b=s.create('alpha-v2','Alpha 闪电'),
    c=s.create('alpha-lic','Alpha 第三项','B');
  s.create('unicode','陈列样机');
  const first=listPublicListings(s.ctx,new URLSearchParams('q=ＡＬＰＨＡ&sku=A&limit=1'));
  assert.equal(first.listings.length,1);
  assert.ok(first.nextCursor);
  const next=listPublicListings(s.ctx,{q:'alpha',sku:'A',limit:1,cursor:first.nextCursor});
  assert.deepEqual(new Set([first.listings[0].id,next.listings[0].id]),new Set([a.id,b.id]));
  assert.equal(next.nextCursor,null);
  assert.deepEqual(listPublicListings(s.ctx,{q:'alpha',sku:'B'}).listings.map(x=>x.id),[c.id]);
  assert.equal(listPublicListings(s.ctx,{q:'陈列'}).listings.length,1);
  assert.throws(()=>listPublicListings(s.ctx,{q:'alpha',sku:'B',cursor:first.nextCursor}),err(422,'BAD_INPUT'));
  assert.throws(()=>listPublicListings(s.ctx,{q:'',sku:'A',cursor:first.nextCursor}),err(422,'BAD_INPUT'));
  assert.throws(()=>listPublicListings(s.ctx,{q:'alpha',sku:'A',cursor:first.nextCursor.slice(0,-1)+'!'}),err(422,'BAD_INPUT'));
  for(const input of [new URLSearchParams('q=x&q=z'),{limit:-1},{limit:'51'},{sku:'C'},{q:'x\u0000y'},{seller:'secret'}]){
    assert.throws(()=>listPublicListings(s.ctx,input),err(422,'BAD_INPUT'));
  }
  assert.throws(()=>getPublicListing(s.ctx,'abc/%/..'),err(404,'NOT_FOUND'));
  assert.throws(()=>getPublicListing(s.ctx,'00000000-0000-0000-0000-000000000000'),err(404,'NOT_FOUND'));
});

test('a bounded all-ineligible scan only returns an opaque continuation; later authorized row is reachable',t=>{
  const s=scenario(t);
  for(let i=1;i<=26;i++)s.seedRecord('10000000-0000-0000-0000-'+String(i).padStart(12,'0'),'隐藏样机');
  const visible='20000000-0000-0000-0000-000000000000';
  s.seedRecord(visible,'授权样机',true);
  const first=listPublicListings(s.ctx,{limit:1});
  assert.deepEqual(first.listings,[]);
  assert.ok(first.nextCursor);
  assert.equal(s.publicCalls,25);
  assert.ok(!first.nextCursor.includes('10000000'));
  const second=listPublicListings(s.ctx,{limit:1,cursor:first.nextCursor});
  assert.deepEqual(second.listings.map(x=>x.id),[visible]);
  assert.equal(second.nextCursor,null);
});

test('only the initiating authorized buyer can view a minimal purchase record, even within a tenant',t=>{
  const s=scenario(t), a=s.create('buyer-linked','云端项目'), b=s.create('other-linked','另一个项目');
  const order=s.lock(a),other=s.lock(b,otherBuyer);
  assert.throws(()=>s.detail(order.id,seller),err(404,'NOT_FOUND'));
  assert.throws(()=>s.detail(order.id,otherBuyer),err(404,'NOT_FOUND'));
  assert.throws(()=>s.detail(order.id,{...buyer,userId:'other-buyer-same-team'}),err(404,'NOT_FOUND'));
  assert.throws(()=>s.detail(order.id,{...buyer,role:'auditor'}),err(403,'FORBIDDEN'));
  assert.throws(()=>s.detail(other.id,buyer),err(404,'NOT_FOUND'));
  assert.throws(()=>storefront.handle({...s.ctx,actor:buyer,storefrontEnabled:false},'storefront.purchases',{}),err(403,'STOREFRONT_DISABLED'));
  const detail=s.detail(order.id);
  assert.deepEqual(detail,{id:order.id,listingId:a.id,codename:'云端项目',sku:'A',currency:'CNY',priceMinor:2300,state:'HELD',revision:1,
    lockedAt:at,contractStatus:'PENDING',paymentStatus:'NOT_STARTED',ownershipStatus:'NOT_TRANSFERRED',disputeOpen:false,
    canRecordContract:true,canRequestPayment:false,canConfirmTransfer:false,buyerConfirmed:false,sellerConfirmed:false});
  assert.deepEqual(s.mine().purchases,[detail]);
  assert.deepEqual(s.mine({listingId:b.id}).purchases,[]);
  assert.deepEqual(storefront.handle({...s.ctx,actor:buyer},'storefront.purchase',{lockId:order.id}).purchase,detail);
  const extra=s.create('second-buyer-linked','后续项目');
  const second=s.lock(extra);
  const page=s.mine({limit:1});
  assert.ok(page.nextCursor);
  assert.deepEqual(new Set(s.mine({limit:1,cursor:page.nextCursor}).purchases.concat(page.purchases).map(x=>x.id)),new Set([order.id,second.id]));
  assert.throws(()=>s.mine({cursor:page.nextCursor},otherBuyer),err(422,'BAD_INPUT'));
  s.ctx.db.prepare("DELETE FROM market_audit WHERE order_id=? AND type='ORDER_LOCKED'").run(order.id);
  assert.throws(()=>s.detail(order.id),err(404,'NOT_FOUND'));
});

test('purchase projection keeps contract, payment receipt, dispute and transfer distinct',t=>{
  const s=scenario(t),order=s.lock(s.create('ordered','交易样机'));
  s.command(seller,'contract',order,{evidenceRef:'private-contract-proof'});
  assert.equal(s.detail(order.id).contractStatus,'EFFECTIVE');
  const first=s.command(buyer,'payment',order,{kind:'COLLECT'}).instruction;
  assert.equal(s.detail(order.id).paymentStatus,'PENDING');
  s.notify(first,'UNKNOWN',1);
  assert.equal(s.detail(order.id).paymentStatus,'UNKNOWN');
  s.notify(first,'SUCCEEDED',2);
  const paid=s.detail(order.id);
  assert.equal(paid.paymentStatus,'RECEIVED');
  assert.equal(paid.ownershipStatus,'NOT_TRANSFERRED');
  s.command(buyer,'confirm',order);s.command(seller,'confirm',order);
  s.command(seller,'transfer',order);
  const moved=s.detail(order.id);
  assert.equal(moved.state,'MOVED');
  assert.equal(moved.ownershipStatus,'TRANSFERRED');
  s.command(buyer,'dispute',order,{reason:'private-dispute-text'});
  const disputed=s.detail(order.id);
  assert.equal(disputed.disputeOpen,true);
  const serialized=JSON.stringify(disputed);
  for(const hidden of [first.id,'private-buyer','private-seller','private-contract','private-dispute','private-receipt','private-synthetic-provider','evidence','manifest','balance','buildSha256','certificate']){
    assert.ok(!serialized.includes(hidden),hidden);
  }
});

test('refund receipt is required to report refund; no disclosure of evidence links',t=>{
  const s=scenario(t),order=s.lock(s.create('cancelled','退订样机'));
  const collect=s.command(buyer,'payment',order,{kind:'COLLECT'}).instruction;
  s.notify(collect,'SUCCEEDED',1);
  s.command(buyer,'cancel',order,{evidenceRef:'private-cancel-proof'});
  const refund=s.command(seller,'payment',order,{kind:'REFUND'}).instruction;
  assert.equal(s.detail(order.id).paymentStatus,'REFUND_PENDING');
  s.notify(refund,'UNKNOWN',2);
  assert.equal(s.detail(order.id).paymentStatus,'REFUND_UNKNOWN');
  s.notify(refund,'SUCCEEDED',3);
  assert.equal(s.detail(order.id).paymentStatus,'REFUNDED');
  s.command(buyer,'close',order);
  const closed=s.detail(order.id);
  assert.equal(closed.state,'CLOSED_UNSOLD');
  assert.equal(closed.ownershipStatus,'NOT_TRANSFERRED');
  assert.equal(closed.paymentStatus,'REFUNDED');
});

test('storefront lock checks live public approval and exact buyer qualification before returning only purchase',t=>{
  const s=scenario(t);
  const pending=s.create('request-facade','独立柜台','A',false);
  const act=(action,body,actor=buyer)=>storefront.handle({...s.ctx,actor},'storefront.'+action,body);
  const good={listingId:pending.id,revision:1,evidenceRef:'buyer-private-proof'};
  assert.throws(()=>act('lock',good),err(404,'NOT_FOUND'));
  assert.equal(s.ctx.db.prepare('SELECT count(*) AS n FROM market_orders').get().n,0);
  s.approve(pending);
  assert.throws(()=>act('lock',good,seller),err(403,'FORBIDDEN'));
  assert.throws(()=>act('lock',{...good,revision:9}),err(409,'STALE_REVISION'));
  assert.throws(()=>act('lock',{...good,evidenceRef:'not-approved'}),err(403,'MARKET_EVIDENCE_REQUIRED'));
  assert.equal(s.ctx.db.prepare('SELECT count(*) AS n FROM market_orders').get().n,0);
  const result=act('lock',good);
  assert.deepEqual(Object.keys(result),['purchase']);
  assert.deepEqual(result.purchase,s.detail(result.purchase.id));
  assert.equal(result.purchase.canRecordContract,true);
  assert.equal(result.purchase.canRequestPayment,false);
  assert.equal(result.purchase.canConfirmTransfer,false);
  assert.throws(()=>act('lock',good,otherBuyer),err(404,'NOT_FOUND'));
  assert.equal(s.ctx.db.prepare('SELECT count(*) AS n FROM market_orders').get().n,1);
  const serialized=JSON.stringify(result);
  for(const secret of [good.evidenceRef,seller.tenantId,buyer.tenantId,sha,'manifest','balance','authorization']){
    assert.ok(!serialized.includes(secret),secret);
  }
});

test('same-buyer facade records existing contract, collection and confirmation without settling or moving',t=>{
  const s=scenario(t),order=s.lock(s.create('checkout-facade','三步下单'));
  const who={...buyer,userId:'different-user-same-tenant'};
  const call=(name,body={},actor=buyer)=>storefront.handle({...s.ctx,actor},'storefront.'+name,{
    orderId:order.id,revision:s.detail(order.id).revision,...body,
  });
  const initial=s.detail(order.id);
  assert.throws(()=>call('request_payment'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  assert.throws(()=>call('confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  assert.throws(()=>call('record_contract',{evidenceRef:'private-contract-proof'},who),err(404,'NOT_FOUND'));
  assert.throws(()=>call('record_contract',{evidenceRef:'private-contract-proof'},otherBuyer),err(404,'NOT_FOUND'));
  assert.throws(()=>call('record_contract',{evidenceRef:'not-approved'}),err(403,'MARKET_EVIDENCE_REQUIRED'));
  assert.deepEqual(s.detail(order.id),initial);
  const contract=call('record_contract',{evidenceRef:'private-contract-proof'});
  assert.deepEqual(Object.keys(contract),['purchase']);
  assert.equal(contract.purchase.contractStatus,'EFFECTIVE');
  assert.equal(contract.purchase.canRecordContract,false);
  assert.equal(contract.purchase.canRequestPayment,true);
  assert.equal(contract.purchase.paymentStatus,'NOT_STARTED');
  assert.throws(()=>call('request_payment',{},who),err(404,'NOT_FOUND'));
  assert.throws(()=>call('request_payment',{revision:initial.revision}),err(409,'STALE_REVISION'));
  assert.throws(()=>call('request_payment',{kind:'SELLER'}),err(422,'BAD_INPUT'));
  assert.equal(s.ctx.db.prepare('SELECT count(*) AS n FROM market_instructions').get().n,0);
  const pending=call('request_payment');
  assert.deepEqual(Object.keys(pending),['purchase']);
  assert.equal(pending.purchase.paymentStatus,'PENDING');
  assert.equal(pending.purchase.canRequestPayment,false);
  assert.equal(pending.purchase.canConfirmTransfer,false);
  assert.equal(pending.purchase.ownershipStatus,'NOT_TRANSFERRED');
  assert.throws(()=>call('request_payment'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  assert.throws(()=>call('confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));

  const created=s.ctx.db.prepare('SELECT kind,body FROM market_instructions WHERE order_id=?').all(order.id);
  assert.deepEqual(created.map(x=>x.kind),['COLLECT']);
  const instruction=JSON.parse(created[0].body);
  s.notify(instruction,'UNKNOWN',1);
  assert.equal(s.detail(order.id).paymentStatus,'UNKNOWN');
  assert.throws(()=>call('confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  s.notify(instruction,'SUCCEEDED',2);
  assert.equal(s.detail(order.id).paymentStatus,'RECEIVED');
  assert.equal(s.detail(order.id).canConfirmTransfer,true);
  assert.throws(()=>call('confirm_transfer',{},who),err(404,'NOT_FOUND'));
  const confirmed=call('confirm_transfer');
  assert.equal(confirmed.purchase.buyerConfirmed,true);
  assert.equal(confirmed.purchase.sellerConfirmed,false);
  assert.equal(confirmed.purchase.canConfirmTransfer,false);
  assert.equal(confirmed.purchase.ownershipStatus,'NOT_TRANSFERRED');
  assert.equal(confirmed.purchase.state,'HELD');
  assert.throws(()=>call('confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  s.command(seller,'confirm',order);
  assert.equal(s.detail(order.id).sellerConfirmed,true);
  assert.equal(s.detail(order.id).ownershipStatus,'NOT_TRANSFERRED');
  const serialized=JSON.stringify([contract,pending,confirmed]);
  for(const secret of [instruction.id,instruction.providerId,'private-contract-proof','private-contract-id','private-receipt','manifest','balance',sha]){
    assert.ok(!serialized.includes(secret),secret);
  }
});

test('disputes, cancellation and rejected payment never advance through the facade',t=>{
  const s=scenario(t);
  const a=s.lock(s.create('non-transition-a','付款已拒'));
  const b=s.lock(s.create('non-transition-b','已取消'));
  const c=s.lock(s.create('non-transition-c','争议中'));
  const call=(order,action,body={})=>storefront.handle({...s.ctx,actor:buyer},'storefront.'+action,{
    orderId:order.id,revision:s.detail(order.id).revision,...body,
  });
  s.command(seller,'contract',a,{evidenceRef:'private-contract-proof'});
  call(a,'request_payment');
  const instruction=JSON.parse(s.ctx.db.prepare('SELECT body FROM market_instructions WHERE order_id=?').get(a.id).body);
  s.notify(instruction,'NOT_ACCEPTED',3);
  assert.equal(s.detail(a.id).paymentStatus,'NOT_ACCEPTED');
  assert.throws(()=>call(a,'request_payment'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  assert.throws(()=>call(a,'confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
  s.command(buyer,'cancel',b,{evidenceRef:'private-cancel-proof'});
  s.command(buyer,'dispute',c,{reason:'private-dispute-text'});
  for(const order of [b,c]){
    const current=s.detail(order.id);
    assert.deepEqual([current.canRecordContract,current.canRequestPayment,current.canConfirmTransfer],[false,false,false]);
    assert.throws(()=>call(order,'record_contract',{evidenceRef:'private-contract-proof'}),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
    assert.throws(()=>call(order,'request_payment'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
    assert.throws(()=>call(order,'confirm_transfer'),err(409,'STOREFRONT_ACTION_UNAVAILABLE'));
    assert.deepEqual(s.detail(order.id),current);
  }
  assert.equal(s.ctx.db.prepare('SELECT count(*) AS n FROM market_instructions').get().n,1);
});
