import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,generateKeyPairSync,sign,verify} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {fileURLToPath} from 'node:url';
import * as market from '../commercial-market/index.mjs';
import {createInstitutionAdapter} from './index.mjs';
import {installInstitutionBindings,readInstitutionEvent,runInstitutionOperation} from '../../apps/commercial-server/institution.mjs';
import {canon} from '../../apps/commercial-server/authority.mjs';

const tag='game-factory-institution-settlement-v1',day=86_400_000;
const hash=x=>createHash('sha256').update(x).digest('hex');
const cert=k=>hash(k.publicKey.export({format:'der',type:'spki'}));
const pair=()=>generateKeyPairSync('ed25519');
const baseTime=1_800_000_000_000;
const keys={capability:pair(),settlement:pair(),merchant:pair(),other:pair()};
const mode='STAGING',providerId='financial-sandbox',merchantId='merchant-test',origin='https://institution.invalid';
const body=x=>Buffer.from(JSON.stringify(x));
const prefix=(purpose,raw)=>Buffer.concat([Buffer.from(tag+':'+purpose+'\n'),raw]);
function signed(value,purpose,key){
  const rawBody=body(value);
  return {rawBody,signature:sign(null,prefix(purpose,rawBody),key.privateKey).toString('base64url')};
}
function options({now=()=>baseTime,transport=null,change={},mode:runMode=mode,approved={}}={}){
  const capability={protocol:tag,capabilityId:'permit-1',mode:runMode,providerId,merchantId,origin,currency:'CNY',
    contractRef:'signed-contract-fixture',regulatoryApprovalRef:'fictional-institution-fixture',
    custodyAccountRef:'custody-cny',warrantyAccountRef:'warranty-cny',platformAccountRef:'platform-cny',
    settlementKeySha256:cert(keys.settlement),merchantKeySha256:cert(keys.merchant),
    scopes:['CUSTODY_COLLECT','SELLER_SETTLEMENT','PLATFORM_COMMISSION','SEGREGATED_WARRANTY_HOLD',
      'SEGREGATED_WARRANTY_RELEASE','CUSTODY_REFUND'],issuedAt:now()-1000,expiresAt:now()+10*day,...change};
  const {rawBody,signature}=signed(capability,'capability',keys.capability);
  return {enabled:true,mode:runMode,providerId,merchantId,origin,now,
    capabilityEnvelope:{payload:rawBody.toString('base64url'),signature},
    capabilityPublicKey:keys.capability.publicKey,settlementPublicKey:keys.settlement.publicKey,
    merchantPrivateKey:transport?keys.merchant.privateKey:null,transport,...approved};
}
function fake(){
  let t=baseTime,counter=0,loseDispatch=false;
  const calls=[],remote=new Map(),now=()=>t;
  const receipt=(req,result='SUCCEEDED',overrides={})=>{
    const r={protocol:tag,mode:req.mode,providerId,merchantId,capabilityId:'permit-1',receiptId:'receipt-'+(++counter),
      institutionRef:'inst-'+req.instruction.instructionId,operationId:req.operationId,instructionSha256:req.instructionSha256,
      instruction:req.instruction,result,occurredAt:t,signedAt:t,...overrides};
    return signed(r,'receipt',keys.settlement);
  };
  const transport=async req=>{
    const decoded=JSON.parse(req.body),purpose=decoded.purpose;
    assert.equal(new URL(req.url).pathname,'/v1/custody/'+purpose);
    assert.equal(req.method,'POST');
    assert.equal(req.redirect,'error');
    assert.ok(verify(null,prefix(purpose,req.body),keys.merchant.publicKey,
      Buffer.from(req.headers['X-Game-Factory-Institution-Signature'],'base64url')));
    assert.equal(req.headers['Idempotency-Key'],decoded.operationId);
    calls.push({purpose,...decoded});
    if(purpose==='dispatch'){
      remote.set(decoded.operationId,decoded);
      if(loseDispatch){loseDispatch=false;throw Error('mock accepted after local timeout');}
    }else assert.ok(remote.has(decoded.operationId));
    return {status:200,...receipt(decoded)};
  };
  return {transport,now,clock:n=>{t=n;},lose:()=>{loseDispatch=true;},calls,receipt};
}
function dbFixture(mock,dbPath=':memory:'){
  const db=new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys=ON;');
  market.install(db);
  installInstitutionBindings(db);
  const institution=createInstitutionAdapter(options(mock));
  const authority={institution:{enabled:true,providerId,buyerAccounts:{'buyer-tenant':'payer-known'},
    sellerAccounts:{'seller-tenant':'seller-frozen'}},provider:{id:providerId,tenantId:'institution-tenant'}};
  const buyer={role:'buyer',tenantId:'buyer-tenant',userId:'buyer-user'},seller={role:'owner',tenantId:'seller-tenant',userId:'seller-user'};
  const provider={role:'provider',tenantId:'institution-tenant',userId:'provider-webhook'};
  const orderId='order-real',listingId='listing-real';
  const manifest={buyerTenantId:buyer.tenantId,sellerTenantId:seller.tenantId,
    terms:{currency:'CNY',priceMinor:12000,commissionMinor:900,warrantyMinor:500,warrantyDays:1}};
  const order={id:orderId,listingId,buyerTenantId:buyer.tenantId,sellerTenantId:seller.tenantId,state:'HELD',revision:1,
    manifest,manifestSha256:hash(body(manifest)),balance:{received:0,escrow:0,warranty:0,seller:0,platform:0,refunded:0}};
  db.prepare("INSERT INTO market_listings VALUES(?,?,?,?,?,?)").run(listingId,'root-x',seller.tenantId,'LOCKED',1,'{}');
  db.prepare("INSERT INTO market_orders VALUES(?,?,?,?,?,?,?)").run(orderId,listingId,seller.tenantId,buyer.tenantId,'HELD',1,JSON.stringify(order));
  const get=()=>JSON.parse(db.prepare('SELECT body FROM market_orders WHERE id=?').get(orderId).body);
  const marketCtx=(actor,verified=null)=>({db,actor,now:mock.now(),market:{enabled:true,providerId,verifyReceipt:()=>verified},
    fail:(code)=>{throw Error(code);}});
  const create=(kind,who=seller)=>market.handle(marketCtx(who),'market.payment',{kind,orderId,revision:get().revision}).instruction;
  function receive(event){
    db.exec('BEGIN IMMEDIATE');
    try{
      const receipt=readInstitutionEvent({db,authority,institution,body:event.rawBody,signature:event.signature});
      const result=receipt?market.handle(marketCtx(provider,receipt),'market.receipt',{payload:receipt}):null;
      db.exec('COMMIT');return result;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  const invoke=(action,i)=>runInstitutionOperation({action,db,authority,institution,instructionId:i.id,now:mock.now});
  const dispatch=i=>invoke('dispatch',i);
  const move=()=>{const next={...get(),state:'MOVED'};db.prepare("UPDATE market_orders SET state='MOVED',body=? WHERE id=?").run(JSON.stringify(next),orderId);};
  const cancel=()=>{const next={...get(),cancellation:{at:mock.now()}};db.prepare("UPDATE market_orders SET body=? WHERE id=?").run(JSON.stringify(next),orderId);};
  return {db,institution,authority,buyer,seller,orderId,get,create,invoke,receive,dispatch,move,cancel};
}

test('authenticated institution commits platform commission and segregated warranty hold/release against frozen market ledger',async()=>{
  const m=fake(),f=dbFixture(m);
  try {
    const col=f.create('COLLECT',f.buyer);
    const prep=await f.invoke('prepare',col);
    assert.equal(m.calls.length,0);
    await f.dispatch(col);
    const collection=m.calls.at(-1);
    assert.equal(collection.operationId,prep.operationId);
    assert.equal(f.get().balance.received,0,'synchronous observation is not a ledger receipt');
    const colEvent=m.receipt(collection);
    assert.equal(f.receive(colEvent).receipt.result,'SUCCEEDED');
    assert.equal(f.receive(colEvent).replayed,true);
    f.move();
    // Adjusting an account mapping after collection cannot redirect the seller proceeds.
    f.authority.institution.sellerAccounts['seller-tenant']='seller-reconfigured';
    const plat=f.create('PLATFORM');await f.dispatch(plat);
    const platform=m.calls.at(-1);
    assert.equal(platform.instruction.destinationAccountRef,'platform-cny');
    assert.equal(platform.instruction.sourceOperationId,collection.operationId);
    assert.equal(f.receive(m.receipt(platform,'SUCCEEDED',{instruction:{...platform.instruction,amountMinor:999}})),null);
    assert.equal(f.get().balance.platform,0);
    f.receive(m.receipt(platform));
    const seller=f.create('SELLER');await f.dispatch(seller);
    assert.equal(m.calls.at(-1).instruction.destinationAccountRef,'seller-frozen');
    f.receive(m.receipt(m.calls.at(-1)));
    const hold=f.create('WARRANTY_HOLD');await f.dispatch(hold);
    const h=m.calls.at(-1);
    assert.equal(h.instruction.destinationAccountRef,'warranty-cny');
    f.receive(m.receipt(h));
    assert.equal(f.get().balance.warranty,500);
    assert.throws(()=>f.create('WARRANTY_RELEASE'),/INVALID_PAYMENT_STATE/);
    m.clock(baseTime+day);
    const release=f.create('WARRANTY_RELEASE');await f.dispatch(release);
    const r=m.calls.at(-1);
    assert.equal(r.instruction.notBefore,baseTime+day);
    assert.equal(r.instruction.sourceOperationId,h.operationId);
    assert.equal(r.instruction.sourceInstitutionRef,'inst-'+hold.id);
    assert.equal(r.instruction.sourceAccountRef,'warranty-cny');
    assert.equal(r.instruction.destinationAccountRef,'seller-frozen');
    assert.equal(f.receive(m.receipt(r,'SUCCEEDED',{occurredAt:baseTime+day-1})),null);
    assert.equal(f.get().balance.warranty,500);
    f.receive(m.receipt(r));
    assert.deepEqual(f.get().balance,{received:12000,escrow:0,warranty:0,seller:11100,platform:900,refunded:0});
  } finally {f.db.close();}
});
test('uncertain dispatch never resends: authenticated reconciliation and webhook recover the same operation',async()=>{
  const m=fake(),f=dbFixture(m);
  try{
    const col=f.create('COLLECT',f.buyer);m.lose();
    await assert.rejects(f.dispatch(col),{code:'INSTITUTION_OUTCOME_UNKNOWN',disposition:'RECONCILE'});
    await assert.rejects(f.dispatch(col),{code:'INSTITUTION_ALREADY_ATTEMPTED_RECONCILE'});
    const old=m.calls.at(-1);
    const checked=await f.invoke('reconcile',col);
    assert.equal(checked.operationId,old.operationId);
    assert.deepEqual(m.calls.map(x=>x.purpose),['dispatch','reconcile']);
    assert.equal(f.get().balance.received,0);
    const good=m.receipt(old),bad={...good,signature:sign(null,prefix('receipt',good.rawBody),keys.other.privateKey).toString('base64url')};
    assert.equal(f.receive(bad),null);
    assert.equal(f.receive(m.receipt(old,'UNKNOWN')).receipt.result,'UNKNOWN');
    assert.equal(f.get().balance.received,0);
    assert.equal(f.receive(good).receipt.result,'SUCCEEDED');
    f.cancel();
    const refund=f.create('REFUND',f.buyer);await f.dispatch(refund);
    const r=m.calls.at(-1);
    assert.equal(r.instruction.destinationAccountRef,'payer-known');
    assert.equal(r.instruction.sourceOperationId,old.operationId);
    f.receive(m.receipt(r));
    assert.equal(f.get().balance.refunded,12000);
    assert.equal(f.get().balance.escrow,0);
  }finally {f.db.close();}
});
test('institution is default-off, requires distinct pinned keys, scoped capabilities, freshness, and separate exact production approval',async()=>{
  const m=fake(),f=dbFixture(m);
  try{
    const col=f.create('COLLECT',f.buyer);
    await f.dispatch(col);
    const operation=m.calls.at(-1),i=operation.instruction,good=m.receipt(operation);
    assert.throws(()=>createInstitutionAdapter(),{code:'INSTITUTION_CONFIGURATION_REQUIRED'});
    assert.throws(()=>createInstitutionAdapter({...options(m),settlementPublicKey:keys.capability.publicKey}),
      {code:'INSTITUTION_INDEPENDENT_KEYS_REQUIRED'});
    const noCustody=createInstitutionAdapter(options({...m,change:{scopes:['PLATFORM_COMMISSION']}}));
    assert.throws(()=>noCustody.describe(i),{code:'INSTITUTION_OPERATION_NOT_AUTHORIZED'});
    m.clock(baseTime+300_001);
    assert.equal(f.receive(good),null);
    const prod=createInstitutionAdapter(options({...m,mode:'PRODUCTION'}));
    await assert.rejects(prod.dispatch(i),{code:'INSTITUTION_PRODUCTION_APPROVAL_REQUIRED'});
    const approved=createInstitutionAdapter(options({...m,mode:'PRODUCTION',approved:{productionTransportEnabled:true,
      approveProductionInstruction:x=>x.purpose==='dispatch'&&x.operationId===approved.describe(i).operationId&&x.amountMinor===i.amountMinor}}));
    await assert.rejects(approved.dispatch({...i,amountMinor:999}),{code:'INSTITUTION_PRODUCTION_APPROVAL_REQUIRED'});
    assert.equal((await approved.dispatch(i)).receipt.result,'SUCCEEDED','only injected vendor fixture used');
    assert.equal(m.calls.length,2);
  }finally{f.db.close();}
});

test('HTTP callback starts with public verification keys only; forged receipt denied, signed replay credits once',
  {timeout:10_000},async t=>{
  const folder=await mkdtemp(join(tmpdir(),'factory-institution-e2e-')),dbPath=join(folder,'staging.sqlite');
  const m=fake();m.clock(Date.now());
  const f=dbFixture(m,dbPath);
  let child;
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await once(child,'exit');}
    f.db.close();
    await rm(folder,{recursive:true,force:true});
  });
  const col=f.create('COLLECT',f.buyer);await f.dispatch(col);
  const receipt=m.receipt(m.calls.at(-1));
  const authority=join(folder,'authority.json'),identities=join(folder,'identities.json');
  const capabilityKey=join(folder,'capability.pub'),settlementKey=join(folder,'settlement.pub');
  const token='http_fixture_provider_not_an_external_secret',secretHex=hash('local legacy HMAC regression fixture');
  await Promise.all([
    writeFile(authority,JSON.stringify({...f.authority,marketEnabled:true,provider:{...f.authority.provider,secretHex},institution:{...f.authority.institution,
      mode,merchantId,origin,capabilityEnvelope:options(m).capabilityEnvelope}}),{mode:0o600}),
    writeFile(identities,JSON.stringify({principals:[{role:'provider',tenantId:f.authority.provider.tenantId,
      userId:'static-provider-fixture',tokenHash:hash(token)}]}),{mode:0o600}),
    writeFile(capabilityKey,keys.capability.publicKey.export({type:'spki',format:'pem'})),
    writeFile(settlementKey,keys.settlement.publicKey.export({type:'spki',format:'pem'})),
  ]);
  const listener=createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;
  await new Promise((resolve,reject)=>listener.close(e=>e?reject(e):resolve()));
  child=spawn(process.execPath,['apps/commercial-server/server.mjs'],{
    cwd:fileURLToPath(new URL('../../',import.meta.url)),
    env:{PATH:process.env.PATH,COMMERCIAL_PORT:String(port),FACTORY_COMMERCIAL_DB:dbPath,FACTORY_COMMERCIAL_AUTHORITY:authority,
      FACTORY_COMMERCIAL_IDENTITIES:identities,FACTORY_INSTITUTION_WEBHOOK_ENABLED:'operator-reviewed',
      FACTORY_INSTITUTION_CAPABILITY_PUBKEY_FILE:capabilityKey,FACTORY_INSTITUTION_SETTLEMENT_PUBKEY_FILE:settlementKey},
    stdio:['ignore','pipe','pipe'],
  });
  let errors='';child.stderr.on('data',x=>{errors+=x;});
  const base='http://127.0.0.1:'+port+'/commercial';let health;
  for(let attempt=0;attempt<50;attempt++){
    try{health=await fetch(base+'/health').then(r=>r.json());if(health.ok)break;}catch{}
    if(child.exitCode!==null)break;
    await new Promise(r=>setTimeout(r,30));
  }
  assert.equal(health?.capabilities?.institutionSettlement,true,errors);
  assert.equal(health.capabilities.livePayment,false);
  const legacyPayload={providerId,receiptId:'legacy-bypass',instructionId:col.id,orderId:f.orderId,kind:col.kind,
    amountMinor:col.amountMinor,currency:col.currency,result:'SUCCEEDED'};
  const legacySignature=createHmac('sha256',Buffer.from(secretHex,'hex')).update('game-factory-v1\n').update(canon(legacyPayload)).digest('hex');
  const legacy=await fetch(base+'/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,
    'Idempotency-Key':'legacy-fixture-001'},body:JSON.stringify({action:'market.receipt',body:{payload:legacyPayload,signature:legacySignature}})});
  assert.equal(legacy.status,403);
  const send=(signature)=>fetch(base+'/provider/institution-webhook',{method:'POST',
    headers:{'Content-Type':'application/json','X-Game-Factory-Institution-Signature':signature},body:receipt.rawBody});
  assert.equal((await send('invalid')).status,400);
  assert.equal(f.get().balance.received,0);
  assert.equal((await send(receipt.signature)).status,200);
  assert.equal((await send(receipt.signature)).status,200);
  assert.equal(f.get().balance.received,12000);
  assert.equal(f.db.prepare('SELECT count(*) n FROM market_receipts').get().n,1);
});
