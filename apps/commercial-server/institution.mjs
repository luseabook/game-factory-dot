import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createInstitutionAdapter,KINDS,InstitutionError} from '../../packages/institutional-settlement/index.mjs';

const safe=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(x);
const sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const amount=n=>Number.isSafeInteger(n)&&n>0&&n<=1_000_000_000_000;
const money=n=>Number.isSafeInteger(n)&&n>=0&&n<=1_000_000_000_000;
const parse=r=>r?JSON.parse(r.body):null;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const stop=code=>{throw new InstitutionError(code);};

export function installInstitutionBindings(db){
  db.exec(`CREATE TABLE IF NOT EXISTS institution_settlement_attempts(
    instruction_id TEXT PRIMARY KEY REFERENCES market_instructions(id),
    provider_id TEXT NOT NULL, mode TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL, prepared_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS institution_settlement_observations(
    instruction_id TEXT PRIMARY KEY REFERENCES institution_settlement_attempts(instruction_id),
    provider_id TEXT NOT NULL, mode TEXT NOT NULL, institution_ref TEXT NOT NULL,
    UNIQUE(provider_id,mode,institution_ref)
  ) STRICT;`);
}

export function configuredInstitution(authority,{env=process.env,transport=null,now=()=>Date.now()}={}){
  const a=authority.institution;
  if(a?.enabled!==true||!safe(authority.provider?.id)||!safe(authority.provider?.tenantId)||a.providerId!==authority.provider.id)return null;
  if(authority.stripe?.enabled===true&&authority.stripe.providerId===a.providerId)
    stop('INSTITUTION_CANNOT_SHARE_STRIPE_IDENTITY');
  const loadedKey=(name)=>typeof env[name]==='string'&&env[name]?readFileSync(env[name]):undefined;
  return createInstitutionAdapter({enabled:true,mode:a.mode||'STAGING',providerId:a.providerId,merchantId:a.merchantId,origin:a.origin,
    capabilityEnvelope:a.capabilityEnvelope,capabilityPublicKey:loadedKey('FACTORY_INSTITUTION_CAPABILITY_PUBKEY_FILE'),
    settlementPublicKey:loadedKey('FACTORY_INSTITUTION_SETTLEMENT_PUBKEY_FILE'),
    merchantPrivateKey:transport?loadedKey('FACTORY_INSTITUTION_MERCHANT_KEY_FILE'):null,transport,now,
    productionTransportEnabled:env.FACTORY_APPROVE_INSTITUTION_PRODUCTION==='operator-reviewed',
    approveProductionInstruction:i=>Array.isArray(a.productionApprovals)&&a.productionApprovals.some(p=>
      p?.approved===true&&Number.isSafeInteger(p.expiresAt)&&p.expiresAt>now()&&safe(p.operatorRef)&&
      p.purpose===i.purpose&&p.operationId===i.operationId&&p.instructionSha256===i.instructionSha256)});
}
function local(db,id,providerId){
  if(!safe(id))return null;
  const row=db.prepare('SELECT id,order_id,kind,state,body FROM market_instructions WHERE id=?').get(id),i=parse(row);
  if(!i||i.id!==row.id||i.orderId!==row.order_id||!safe(i.orderId)||i.kind!==row.kind||!KINDS.includes(i.kind)||
    i.providerId!==providerId||i.state!==row.state||i.currency!=='CNY'||!amount(i.amountMinor))return null;
  const o=db.prepare('SELECT id,seller_id,buyer_id,state,body FROM market_orders WHERE id=?').get(i.orderId),order=parse(o),terms=order?.manifest?.terms;
  if(!order||order.id!==i.orderId||order.id!==o.id||order.sellerTenantId!==o.seller_id||order.buyerTenantId!==o.buyer_id||
    order.sellerTenantId!==order.manifest?.sellerTenantId||order.buyerTenantId!==order.manifest?.buyerTenantId||
    order.state!==o.state||!safe(order.buyerTenantId)||!safe(order.sellerTenantId)||!sha(order.manifestSha256)||
    order.manifestSha256!==digest(order.manifest)||!terms||terms.currency!=='CNY'||!amount(terms.priceMinor)||
    !money(terms.commissionMinor)||!money(terms.warrantyMinor)||terms.commissionMinor+terms.warrantyMinor>terms.priceMinor)
    return null;
  return {i,order,terms};
}
function accountRef(authority,tenantId,side){
  const map=authority.institution?.[side==='buyer'?'buyerAccounts':'sellerAccounts'];
  return map&&Object.hasOwn(map,tenantId)&&safe(map[tenantId])?map[tenantId]:null;
}
function prior(db,institution,order,kind){
  const r=db.prepare(`SELECT i.id,i.body,a.operation_id,a.body expected,o.institution_ref
    FROM market_instructions i JOIN institution_settlement_attempts a ON a.instruction_id=i.id
    JOIN institution_settlement_observations o ON o.instruction_id=i.id
    WHERE i.order_id=? AND i.kind=? AND i.state='SUCCEEDED' AND a.provider_id=? AND a.mode=?
    AND o.provider_id=a.provider_id AND o.mode=a.mode`).get(order.id,kind,institution.providerId,institution.mode);
  if(!r||!safe(r.institution_ref)||!sha(r.operation_id))return null;
  const expected=JSON.parse(r.expected),state=parse(r);
  try {
    if(expected.instructionId!==r.id||expected.kind!==kind||expected.orderId!==order.id||
       expected.manifestSha256!==order.manifestSha256||expected.amountMinor!==state.amountMinor||
       institution.describe(expected).operationId!==r.operation_id)return null;
  }catch{return null;}
  return {operationId:r.operation_id,ref:r.institution_ref,expected};
}

export function frozenInstitutionInstruction(db,authority,institution,instructionId,now=Date.now()){
  if(!institution||!Number.isSafeInteger(now)||now<0)return null;
  const record=local(db,instructionId,institution.providerId);if(!record)return null;
  const {i,order,terms}=record,type=i.kind,b=order.balance||{};
  if(!institution.supports(type)||order.dispute||!['PENDING','UNKNOWN'].includes(i.state)||
    (['COLLECT','REFUND'].includes(type)?order.state!=='HELD':order.state!=='MOVED')||
    ![b.received,b.escrow,b.warranty].every(money))return null;
  const accounts=institution.accounts;
  const buyer=accountRef(authority,order.buyerTenantId,'buyer');
  const ancestor=type==='COLLECT'?null:prior(db,institution,order,type==='WARRANTY_RELEASE'?'WARRANTY_HOLD':'COLLECT');
  if(type!=='COLLECT'&&!ancestor)return null;
  const beneficiaryAccountRef=ancestor?.expected.beneficiaryAccountRef??accountRef(authority,order.sellerTenantId,'seller');
  let sourceAccountRef=accounts.custody,destinationAccountRef,expectedAmount,notBefore=null;
  if(type==='COLLECT'){
    if(order.cancellation||b.received!==0)return null;
    sourceAccountRef=buyer;destinationAccountRef=accounts.custody;expectedAmount=terms.priceMinor;
  }else if(type==='REFUND'){
    if(!order.cancellation||b.received!==terms.priceMinor||b.escrow!==terms.priceMinor||
       ancestor.expected.destinationAccountRef!==accounts.custody)return null;
    destinationAccountRef=ancestor.expected.sourceAccountRef;expectedAmount=b.escrow;
  }else if(type==='WARRANTY_RELEASE'){
    if(order.cancellation||b.received!==terms.priceMinor||!Number.isSafeInteger(order.warrantyReleaseAt)||now<order.warrantyReleaseAt||
       ancestor.expected.destinationAccountRef!==accounts.warranty||ancestor.expected.amountMinor!==terms.warrantyMinor||
       b.warranty!==terms.warrantyMinor)return null;
    sourceAccountRef=accounts.warranty;destinationAccountRef=beneficiaryAccountRef;expectedAmount=terms.warrantyMinor;notBefore=order.warrantyReleaseAt;
  }else{
    if(order.cancellation||b.received!==terms.priceMinor||ancestor.expected.destinationAccountRef!==accounts.custody)return null;
    if(type==='SELLER'){destinationAccountRef=beneficiaryAccountRef;expectedAmount=terms.priceMinor-terms.commissionMinor-terms.warrantyMinor;}
    if(type==='PLATFORM'){destinationAccountRef=accounts.platform;expectedAmount=terms.commissionMinor;}
    if(type==='WARRANTY_HOLD'){destinationAccountRef=accounts.warranty;expectedAmount=terms.warrantyMinor;}
    if(!money(expectedAmount)||b.escrow<expectedAmount)return null;
  }
  if(expectedAmount!==i.amountMinor||!safe(sourceAccountRef)||!safe(destinationAccountRef)||!safe(beneficiaryAccountRef))return null;
  const value={instructionId:i.id,orderId:order.id,manifestSha256:order.manifestSha256,kind:type,
    amountMinor:expectedAmount,currency:'CNY',buyerTenantId:order.buyerTenantId,sellerTenantId:order.sellerTenantId,
    beneficiaryAccountRef,sourceAccountRef,destinationAccountRef,sourceOperationId:ancestor?.operationId??null,
    sourceInstitutionRef:ancestor?.ref??null,notBefore};
  return institution.describe(value);
}
function bound(db,institution,id){
  if(!institution||!safe(id))return null;
  const r=db.prepare('SELECT * FROM institution_settlement_attempts WHERE instruction_id=?').get(id);
  const l=local(db,id,institution.providerId);
  if(!r||!l||r.mode!==institution.mode||r.provider_id!==institution.providerId||!Number.isSafeInteger(r.prepared_at)||r.prepared_at<0)return null;
  const v=institution.describe(parse(r)),i=v.instruction;
  if(r.operation_id!==v.operationId||i.instructionId!==id||i.orderId!==l.order.id||i.kind!==l.i.kind||
    i.amountMinor!==l.i.amountMinor||i.manifestSha256!==l.order.manifestSha256||
    i.buyerTenantId!==l.order.buyerTenantId||i.sellerTenantId!==l.order.sellerTenantId)return null;
  return {...v,preparedAt:r.prepared_at};
}
export async function runInstitutionOperation({db,authority,institution,instructionId,action,now=()=>Date.now()}){
  if(!institution||!['prepare','dispatch','reconcile'].includes(action))stop('INSTITUTION_OPERATION_NOT_AUTHORIZED');
  if(action==='reconcile'){
    const prepared=bound(db,institution,instructionId);
    if(!prepared)stop('INSTITUTION_ATTEMPT_NOT_FOUND');
    return institution.reconcile(prepared.instruction,{preparedAt:prepared.preparedAt});
  }
  if(action==='prepare'){
    const prepared=bound(db,institution,instructionId)??frozenInstitutionInstruction(db,authority,institution,instructionId,now());
    if(!prepared)stop('INSTITUTION_FROZEN_INSTRUCTION_REQUIRED');
    return {operationId:prepared.operationId,instructionSha256:prepared.instructionSha256,kind:prepared.instruction.kind};
  }
  let prepared;
  db.exec('BEGIN IMMEDIATE');
  try{
    if(db.prepare('SELECT 1 FROM institution_settlement_attempts WHERE instruction_id=?').get(instructionId))
      stop('INSTITUTION_ALREADY_ATTEMPTED_RECONCILE');
    prepared=frozenInstitutionInstruction(db,authority,institution,instructionId,now());
    if(!prepared)stop('INSTITUTION_FROZEN_INSTRUCTION_REQUIRED');
    institution.assertTransportReady(prepared.instruction,'dispatch');
    prepared.preparedAt=now();
    db.prepare('INSERT INTO institution_settlement_attempts VALUES(?,?,?,?,?,?)').run(instructionId,institution.providerId,
      institution.mode,prepared.operationId,JSON.stringify(prepared.instruction),prepared.preparedAt);
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  // A crash or timeout after the local journal write is always ambiguous. Never automatically send again.
  return institution.dispatch(prepared.instruction,{preparedAt:prepared.preparedAt});
}

// Call only inside the same transaction that records the resulting market receipt.
export function readInstitutionEvent({db,authority,institution,body,signature}){
  if(!institution||authority.institution?.enabled!==true||institution.providerId!==authority.provider?.id||
     !(body instanceof Uint8Array)||body.byteLength>64*1024)return null;
  try{
    // The untrusted body is only a selector. Trust starts with the exact raw signature.
    const id=JSON.parse(Buffer.from(body).toString('utf8'))?.instruction?.instructionId;
    const prepared=bound(db,institution,id);if(!prepared)return null;
    const found=institution.verifyReceipt({rawBody:body,signature,expected:prepared.instruction,preparedAt:prepared.preparedAt});
    if(found.operationId!==prepared.operationId)return null;
    db.prepare('INSERT OR IGNORE INTO institution_settlement_observations VALUES(?,?,?,?)')
      .run(id,institution.providerId,institution.mode,found.institutionRef);
    const saved=db.prepare('SELECT institution_ref FROM institution_settlement_observations WHERE instruction_id=? AND provider_id=? AND mode=?')
      .get(id,institution.providerId,institution.mode);
    if(saved?.institution_ref!==found.institutionRef)return null;
    return found.receipt;
  }catch{return null;}
}
